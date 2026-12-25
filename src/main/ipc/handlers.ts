import { clipboard, ipcMain } from 'electron';
import { BrowserWindow } from 'electron';
import { CollectionStore, isStorableId } from '../stores/collectionStore';
import { defaultRequestOutputs, validateRequestOutputs, withholdOutputsBody } from '../../shared/requestOutputs';
import { HistoryStore } from '../stores/historyStore';
import { buildHistoryRequestMetadata } from '../stores/historyMetadata';
import type { HistoryRequestMetadata } from '../stores/historyMetadata';
import { RequestEngine } from '../engine/requestEngine';
import { OAuthService, type OAuthBindingInput } from '../oauth/oauthService';
import { classifyRequestFailure, RequestFailureError } from '../engine/requestErrors';
import { buildRequestFromCurl } from '../../shared/curlImport';
import { createId } from '../../renderer/utils/id';
import { toPersistedResponseV2, toRendererResponseV2 } from '../../shared/responseContracts';
import { normalizeResponseSnapshotV2 } from '../../shared/responseContracts';
import {
  HISTORY_IPC_MAX_FIELD_BYTES,
  HISTORY_IPC_MAX_HEADERS,
  RESPONSE_PREVIEW_MAX_BYTES,
} from '../../shared/responseLimits';
import type {
  CollectionMoveRequestPayload,
  CurlExportResult,
  IpcRequestPayload,
  PersistedResponseSnapshotV2,
  ResponseFileActionPayload,
  ResponseOperationResultV2,
  ResponseV2,
  HistoryDetail,
  HistoryDetailErrorPayload,
  HttpMethod,
  UpdateDownloadProgress,
  UpdateStatus,
  OAuthBindingPayload,
  OAuthTokenStatus,
  EnvMigrateSecretsPayload,
  EnvRevealSecretPayload,
  CopyCurlPayload,
  OutputsClearPayload,
  OutputsStatusPayload,
  RequestOutputStatus,
  ResponseOperationProgressV2,
} from '@shared/types';
import { LEGACY_HISTORY_ENTRY_MESSAGE } from '@shared/types';
import type { RequestProgressEvent } from '../engine/requestRuntimeAdapters';
import type { WindowsAutoUpdaterService, WindowsAutoUpdaterState } from '../update/autoUpdater';
import { openResponseExternally, saveResponseAs } from './responseFileActions';
import { exportCollectionToFile, importCollectionFromFile } from './collectionFileActions';
import { assertAppPageSender, isAppPageSender, type AppPageCheck } from './trustedSender';

type RequestOperationPayload = IpcRequestPayload & { operationId: string };

type SenderLike = {
  send(channel: string, payload: unknown): void;
  isDestroyed?: () => boolean;
  on?: (event: 'destroyed', listener: () => void) => void;
  once?: (event: 'destroyed', listener: () => void) => void;
  removeListener?: (event: 'destroyed', listener: () => void) => void;
  off?: (event: 'destroyed', listener: () => void) => void;
};

type RequestOperationCoordinatorDeps = {
  requestEngine: {
    executeV2(payload: IpcRequestPayload, parentWindow?: unknown, onProgress?: (event: RequestProgressEvent) => void): Promise<ResponseV2>;
    cancel(): void;
  };
  historyStore: {
    saveSnapshot(snapshot: PersistedResponseSnapshotV2, metadata?: HistoryRequestMetadata): Promise<void>;
  };
  /** The dialog parent for the window that sent the request; undefined opens the dialog unparented. */
  resolveParentWindow?: (sender: SenderLike) => unknown;
  now?: () => number;
  setTimeout?: typeof globalThis.setTimeout;
  clearTimeout?: typeof globalThis.clearTimeout;
};

type HistoryProjectionRow = {
  id: string;
  request_id?: string;
  requestId?: string;
  request_name?: string | null;
  requestName?: string;
  method?: string;
  url?: string | null;
  status?: number;
  duration?: number;
  size?: number;
  timestamp?: number;
  headers?: Array<{ key: string; value: string; enabled: boolean }>;
  response_headers?: Array<{ key: string; value: string; enabled: boolean }> | string | null;
  timings?: Record<string, unknown>;
  response_timings?: Record<string, unknown> | string | null;
  cookies?: Array<Record<string, unknown>>;
  cookies_json?: Array<Record<string, unknown>> | string | null;
  preview_kind?: string | null;
  preview_bytes?: Uint8Array | Buffer | number[] | null;
  preview_captured_bytes?: number | null;
  preview_truncated?: number | boolean | null;
  status_text?: string | null;
  charset?: string | null;
  media_type?: string | null;
  download_outcome?: string | null;
  download_filename?: string | null;
  download_bytes?: number | null;
  body_withheld?: string | null;
};

type HistoryPreviewKind = 'empty' | 'text' | 'image' | 'binary' | 'download-only';

export class HistoryDetailError extends Error {
  readonly payload: HistoryDetailErrorPayload;

  constructor(message: string, payload?: HistoryDetailErrorPayload) {
    const resolved: HistoryDetailErrorPayload = payload ?? { code: 'invalid-history-entry', message, retryable: true };
    super(resolved.message);
    this.name = 'HistoryDetailError';
    this.payload = resolved;
  }

  /** The entry was saved before the method and URL were recorded; its message and retry flag always come from here. */
  static legacy(): HistoryDetailError {
    return new HistoryDetailError(LEGACY_HISTORY_ENTRY_MESSAGE, {
      code: 'legacy-history-entry',
      message: LEGACY_HISTORY_ENTRY_MESSAGE,
      retryable: false,
    });
  }
}

function boundedText(value: string): string {
  return value.slice(0, HISTORY_IPC_MAX_FIELD_BYTES);
}

function decodePreviewBytes(bytes: HistoryProjectionRow['preview_bytes']): string {
  if (!bytes) return '';
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(bytes)) return bytes.subarray(0, RESPONSE_PREVIEW_MAX_BYTES).toString('utf8');
  if (bytes instanceof Uint8Array) return new TextDecoder().decode(bytes.subarray(0, RESPONSE_PREVIEW_MAX_BYTES));
  if (Array.isArray(bytes)) return new TextDecoder().decode(Uint8Array.from(bytes.slice(0, RESPONSE_PREVIEW_MAX_BYTES)));
  return '';
}

function sanitizeHeaders(headers: Array<{ key: string; value: string; enabled: boolean }> | undefined) {
  return (headers ?? []).slice(0, HISTORY_IPC_MAX_HEADERS).flatMap((header) => {
    if (typeof header.key !== 'string' || typeof header.value !== 'string') return [];
    const key = boundedText(header.key);
    return ['set-cookie', 'cookie'].includes(key.toLowerCase())
      ? []
      : [{ key, value: boundedText(header.value), enabled: header.enabled === true }];
  });
}

function sanitizeTimings(timings: Record<string, unknown> | undefined) {
  const result: Record<string, number | string> = {};
  for (const key of ['dns', 'tcp', 'tls', 'ttfb', 'download', 'total'] as const) {
    const value = timings?.[key];
    if (typeof value === 'number') result[key] = value;
  }
  // Validated against the allowed values by normalizeResponseSnapshotV2.
  if (typeof timings?.connection === 'string') result.connection = timings.connection;
  return result;
}

function sanitizeUpdateProgress(progress: Extract<WindowsAutoUpdaterState, { kind: 'downloading' }>['progress']): UpdateDownloadProgress {
  const finite = (value: number): number => Number.isFinite(value) ? value : 0;
  return {
    bytesPerSecond: finite(progress.bytesPerSecond),
    percent: finite(progress.percent),
    total: finite(progress.total),
    transferred: finite(progress.transferred),
  };
}

function sanitizeUpdateErrorMessage(message: string): string {
  const sanitized = message
    .replace(/https?:\/\/[^\s)]+/gi, '[URL redacted]')
    .replace(/\b[A-Za-z]:[\\/][^\s)]*/g, '[path redacted]')
    .replace(/\\\\[^\s)]*/g, '[path redacted]')
    .replace(/\/(?:Users|home|private|tmp|var|opt|mnt)\/[^\s)]*/g, '[path redacted]')
    .slice(0, 512)
    .trim();
  return sanitized || 'Update operation failed.';
}

export function toRendererUpdateStatus(state: WindowsAutoUpdaterState): UpdateStatus {
  switch (state.kind) {
    case 'unsupported':
      return state;
    case 'idle':
      return state;
    case 'checking':
      return state;
    case 'no-update':
      return state;
    case 'available':
      return state;
    case 'downloading':
      return {
        kind: 'downloading',
        currentVersion: state.currentVersion,
        latestVersion: state.latestVersion,
        progress: sanitizeUpdateProgress(state.progress),
      };
    case 'downloaded':
      return {
        kind: 'downloaded',
        currentVersion: state.currentVersion,
        latestVersion: state.latestVersion,
      };
    case 'installing':
      return state;
    case 'error':
      return { ...state, message: sanitizeUpdateErrorMessage(state.message) };
  }
}

function requiredString(value: string | null | undefined, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new HistoryDetailError(`History entry has an invalid ${field}.`);
  return boundedText(value);
}

function requiredNumber(value: number | undefined, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new HistoryDetailError(`History entry has an invalid ${field}.`);
  }
  return value;
}

function requiredDuration(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
    throw new HistoryDetailError('History entry has an invalid duration.');
  }
  return value;
}

function requiredMethod(value: string | undefined): HttpMethod {
  switch (value) {
    case 'GET':
    case 'POST':
    case 'PUT':
    case 'PATCH':
    case 'DELETE':
    case 'HEAD':
    case 'OPTIONS':
      return value;
    default:
      throw new HistoryDetailError('History entry has an invalid method.');
  }
}

function requiredPreviewKind(value: string | null | undefined): HistoryPreviewKind {
  switch (value) {
    case null:
    case undefined:
    case 'empty':
      return 'empty';
    case 'text':
      return 'text';
    case 'image':
      return 'image';
    case 'binary':
      return 'binary';
    case 'download-only':
      return 'download-only';
    default:
      throw new HistoryDetailError('History entry has an unsupported preview kind.');
  }
}

export function projectHistoryEntryForIpc(row: HistoryProjectionRow): HistoryDetail {
  // v0.2.18 and earlier wrote empty method and URL for every row; nothing can be sent or reopened from them.
  if ((row.method ?? '') === '' && (row.url ?? '') === '') {
    throw HistoryDetailError.legacy();
  }
  const id = requiredString(row.id, 'id');
  const requestId = requiredString(row.requestId ?? row.request_id, 'request id');
  const method = requiredMethod(row.method);
  // An empty URL is allowed when the method was recorded: v0.3.0 stores no URL for authored values that are not
  // provably safe to show (for example a variable at the start), and the saved response can still be reopened.
  const url = row.url === '' ? '' : requiredString(row.url, 'URL');
  const status = requiredNumber(row.status, 'status');
  const duration = requiredDuration(row.duration);
  const size = requiredNumber(row.size, 'size');
  const timestamp = requiredNumber(row.timestamp, 'timestamp');
  const headers = sanitizeHeaders(row.headers ?? (Array.isArray(row.response_headers) ? row.response_headers : undefined));
  const previewKind = requiredPreviewKind(row.preview_kind);
  const previewBytes = row.preview_bytes;
  const preview = normalizeResponseSnapshotV2({
    version: 2,
    id,
    requestId,
    status,
    statusText: boundedText(row.status_text ?? ''),
    headers,
    timings: sanitizeTimings(row.timings ?? (row.response_timings && typeof row.response_timings === 'object' ? row.response_timings : undefined)),
    cookies: [],
    preview: previewKind === 'empty'
      ? { kind: 'empty', capturedBytes: 0, totalBytes: 0, truncated: false, completeness: 'unknown' }
      : previewKind === 'text'
        ? {
             kind: 'text', format: 'text', text: decodePreviewBytes(previewBytes), parseState: 'unparsed',
             charset: boundedText(row.charset ?? 'utf-8'), decodeError: false,
             capturedBytes: Math.min(requiredNumber(row.preview_captured_bytes ?? 0, 'captured bytes'), RESPONSE_PREVIEW_MAX_BYTES),
             totalBytes: Math.max(size, Math.min(requiredNumber(row.preview_captured_bytes ?? 0, 'total bytes'), RESPONSE_PREVIEW_MAX_BYTES)),
            truncated: Boolean(row.preview_truncated), completeness: Boolean(row.preview_truncated) ? 'truncated' : 'complete',
          }
        : {
            kind: previewKind === 'download-only' || previewKind === 'image' ? 'download-only' : 'binary',
            mediaType: row.media_type ? boundedText(row.media_type) : null,
            capturedBytes: 0,
            totalBytes: Math.min(requiredNumber(row.download_bytes ?? 0, 'total bytes'), Number.MAX_SAFE_INTEGER),
            truncated: Boolean(row.preview_truncated),
            ...(previewKind === 'image' ? {
              download: { state: 'failed', reason: 'invalid-image', mediaType: row.media_type ? boundedText(row.media_type) : null, receivedBytes: 0 },
            } : {
              download: {
                state: row.download_outcome === 'saved' || row.download_outcome === 'cancelled' || row.download_outcome === 'failed' ? row.download_outcome : 'failed',
                reason: 'binary', mediaType: row.media_type ? boundedText(row.media_type) : null,
                ...(row.download_filename ? { suggestedFileName: boundedText(row.download_filename) } : {}),
                receivedBytes: Math.min(requiredNumber(row.download_bytes ?? 0, 'download bytes'), Number.MAX_SAFE_INTEGER),
              },
            }),
          },
    timestamp,
    size,
  });
  return {
    version: 2,
    id,
    requestId,
    requestName: boundedText(row.requestName ?? row.request_name ?? ''),
    method,
    url,
    status,
    timestamp,
    duration,
    size,
    statusText: preview.statusText,
    headers: preview.headers,
    timings: preview.timings,
    cookies: [],
    preview: preview.preview,
    ...(preview.download ? { download: preview.download } : {}),
    ...(row.body_withheld === 'outputs' ? { bodyWithheld: 'outputs' as const } : {}),
  };
}

/** The progress message for the window, field by field, so engine-only fields never cross IPC. */
function progressMessage(operationId: string, progress: RequestProgressEvent): ResponseOperationProgressV2 {
  return {
    version: 2,
    operationId,
    phase: progress.phase as ResponseOperationProgressV2['phase'],
    receivedBytes: progress.receivedBytes,
    ...(progress.totalBytes === undefined ? {} : { declaredSize: progress.totalBytes }),
    ...(progress.tokenSource === undefined ? {} : { tokenSource: progress.tokenSource }),
  };
}

/**
 * Outputs are kept in memory only, so the history entry of a request that provides them has no body and no header
 * an output reads. The request arrives from the window, so its outputs are checked before they are trusted.
 */
function historySnapshotFor(request: IpcRequestPayload['request'], response: ResponseV2, snapshot: PersistedResponseSnapshotV2): PersistedResponseSnapshotV2 {
  const checked = request.outputs === undefined ? undefined : validateRequestOutputs(request.outputs);
  if (checked?.ok && checked.outputs.enabled) return withholdOutputsBody(snapshot, checked.outputs);
  if (response.outputsNote?.kind === 'updated' || response.outputsNote?.kind === 'not-updated') {
    return withholdOutputsBody(snapshot, { ...defaultRequestOutputs(), values: [] });
  }
  return snapshot;
}

export class RequestOperationCoordinator {
  private readonly settledResults = new Map<string, ResponseOperationResultV2>();
  private activeOperation: {
    operationId: string;
    sender: SenderLike;
    payload: RequestOperationPayload;
    result: Promise<ResponseOperationResultV2>;
    settledResult: ResponseOperationResultV2 | null;
    timer: ReturnType<typeof setTimeout> | null;
    pendingProgress: RequestProgressEvent | null;
    lastProgressAt: number;
    hasSentProgress: boolean;
    destroyedListener: (() => void) | null;
  } | null = null;

  constructor(private readonly deps: RequestOperationCoordinatorDeps) {}

  send(event: { sender: SenderLike }, payload: RequestOperationPayload): Promise<ResponseOperationResultV2> {
    const sender = event.sender;
    if (this.activeOperation && this.activeOperation.settledResult === null) {
      return Promise.resolve({ version: 2, operationId: payload.operationId, kind: 'busy' } satisfies ResponseOperationResultV2);
    }

    const historyMetadata = buildHistoryRequestMetadata(payload.request);
    const resolvedParentWindow = this.deps.resolveParentWindow?.(sender) ?? undefined;
    const now = this.deps.now ?? Date.now;
    const setTimer = this.deps.setTimeout ?? globalThis.setTimeout;
    const clearTimer = this.deps.clearTimeout ?? globalThis.clearTimeout;

    let active = this.activeOperation;
    const operation = {
      operationId: payload.operationId,
      sender,
      payload,
      result: Promise.resolve({ version: 2, operationId: payload.operationId, kind: 'cancelled' } as ResponseOperationResultV2),
      settledResult: null as ResponseOperationResultV2 | null,
      timer: null as ReturnType<typeof setTimeout> | null,
      pendingProgress: null as RequestProgressEvent | null,
      lastProgressAt: 0,
      hasSentProgress: false,
      destroyedListener: null as (() => void) | null,
    };
    this.activeOperation = operation;

    const cleanup = () => {
      if (operation.timer !== null) {
        clearTimer(operation.timer);
        operation.timer = null;
      }
      if (operation.destroyedListener) {
        if (sender.off) sender.off('destroyed', operation.destroyedListener);
        else sender.removeListener?.('destroyed', operation.destroyedListener);
        operation.destroyedListener = null;
      }
      if (this.activeOperation === operation) this.activeOperation = null;
    };

    const flushProgress = () => {
      operation.timer = null;
      if (!operation.pendingProgress || sender.isDestroyed?.()) return;
      sender.send('request:progress', progressMessage(operation.operationId, operation.pendingProgress));
      operation.lastProgressAt = now();
      operation.hasSentProgress = true;
      operation.pendingProgress = null;
    };

    const onProgress = (progress: RequestProgressEvent) => {
      if (progress.requestId !== operation.payload.request.id || sender.isDestroyed?.()) return;
      const currentNow = now();
      const message = progressMessage(operation.operationId, progress);
      if (!operation.hasSentProgress) {
        sender.send('request:progress', message);
        operation.lastProgressAt = currentNow;
        operation.hasSentProgress = true;
        operation.pendingProgress = null;
        if (operation.timer !== null) {
          clearTimer(operation.timer);
          operation.timer = null;
        }
        return;
      }

      if (currentNow - operation.lastProgressAt >= 100) {
        sender.send('request:progress', message);
        operation.lastProgressAt = currentNow;
        operation.pendingProgress = null;
        if (operation.timer !== null) {
          clearTimer(operation.timer);
          operation.timer = null;
        }
        return;
      }

      operation.pendingProgress = progress;
      if (operation.timer === null) {
        operation.timer = setTimer(flushProgress, 100 - (currentNow - operation.lastProgressAt));
      }
    };

    operation.destroyedListener = () => {
      if (operation.settledResult) return;
      this.deps.requestEngine.cancel();
    };
    if (sender.once) sender.once('destroyed', operation.destroyedListener);
    else sender.on?.('destroyed', operation.destroyedListener);

    const completion = this.deps.requestEngine.executeV2(payload, resolvedParentWindow, onProgress)
      .then(async (response) => {
        const snapshot = toPersistedResponseV2(response);
        const liveResponse = toRendererResponseV2(response);
        const result: ResponseOperationResultV2 = snapshot.download
          ? snapshot.download.state === 'failed'
            ? {
                version: 2,
                operationId: payload.operationId,
                kind: 'failed' as const,
                error: {
                  kind: 'transport' as const,
                  code: snapshot.download.failure?.code ?? null,
                  message: snapshot.download.failure?.message ?? 'Download failed.',
                  retryable: true,
                },
              }
            : { version: 2, operationId: payload.operationId, kind: 'download' as const, response: liveResponse, download: snapshot.download }
          : { version: 2, operationId: payload.operationId, kind: 'response' as const, response: liveResponse };
        await this.deps.historyStore.saveSnapshot(historySnapshotFor(payload.request, response, snapshot), historyMetadata);
        operation.settledResult = result;
        this.settledResults.set(operation.operationId, result);
        cleanup();
        return result;
      })
      .catch((err: unknown) => {
        const error = err instanceof RequestFailureError
          ? err.requestError
          : classifyRequestFailure(err, payload.request.url);

        const result: ResponseOperationResultV2 = error.kind === 'cancelled'
          ? { version: 2, operationId: payload.operationId, kind: 'cancelled' as const }
          : {
              version: 2,
              operationId: payload.operationId,
              kind: 'failed' as const,
              error: {
                kind: error.kind,
                code: error.code,
                message: error.message,
                retryable: error.retryable,
              },
            };
        operation.settledResult = result;
        this.settledResults.set(operation.operationId, result);
        cleanup();
        return result;
      });

    operation.result = completion;
    return completion;
  }

  cancel(event: { sender: SenderLike }, operationId: string): Promise<ResponseOperationResultV2> {
    const sender = event.sender;
    const active = this.activeOperation;
    if (!active || active.operationId !== operationId) {
      return Promise.resolve(this.settledResults.get(operationId) ?? { version: 2, operationId, kind: 'cancelled' } satisfies ResponseOperationResultV2);
    }
    if (active.sender !== sender) {
      return Promise.resolve(this.settledResults.get(operationId) ?? { version: 2, operationId, kind: 'cancelled' } satisfies ResponseOperationResultV2);
    }
    if (active.settledResult) {
      this.settledResults.set(operationId, active.settledResult);
      return Promise.resolve(active.settledResult);
    }
    this.deps.requestEngine.cancel();
    return active.result.then((result) => {
      this.settledResults.set(operationId, result);
      return result;
    });
  }
}

interface IpcDeps {
  collectionStore: CollectionStore;
  historyStore: HistoryStore;
  requestEngine: RequestEngine;
  autoUpdaterService: WindowsAutoUpdaterService;
  oauthService: OAuthService;
  /** True for the URL of the app's own page; calls from any other page or frame are refused. */
  isAppPage: AppPageCheck;
}

function validateOAuthPayload(payload: OAuthBindingPayload): OAuthBindingPayload {
  if (!payload || typeof payload !== 'object') throw new Error('Invalid OAuth payload.');
  if (typeof payload.requestId !== 'string' || payload.requestId.length === 0 || payload.requestId.length > 256) throw new Error('Invalid OAuth request ID.');
  if (typeof payload.requestUrl !== 'string' || payload.requestUrl.length === 0 || payload.requestUrl.length > 16 * 1024) throw new Error('Invalid OAuth request URL.');
  if (payload.environmentId !== undefined && (typeof payload.environmentId !== 'string' || payload.environmentId.length > 256)) throw new Error('Invalid OAuth environment ID.');
  if (payload.operationId !== undefined && (typeof payload.operationId !== 'string' || payload.operationId.length === 0 || payload.operationId.length > 128)) throw new Error('Invalid OAuth operation ID.');
  if (!payload.config || typeof payload.config !== 'object') throw new Error('Invalid OAuth configuration.');
  const config = payload.config;
  for (const value of [config.authorizationUrl, config.tokenUrl, config.clientId, config.clientSecret, config.scope, config.redirectUri]) {
    if (typeof value !== 'string' || value.length > 16 * 1024) throw new Error('Invalid OAuth configuration field.');
  }
  return payload;
}

function validateOutputsPayload(payload: OutputsStatusPayload): OutputsStatusPayload {
  if (!payload || typeof payload !== 'object' || !isStorableId(payload.requestId)) throw new Error('Invalid request ID.');
  if (payload.environmentId !== undefined && !isStorableId(payload.environmentId)) throw new Error('Invalid environment ID.');
  return { requestId: payload.requestId, ...(payload.environmentId === undefined ? {} : { environmentId: payload.environmentId }) };
}

export function setupIpcHandlers(deps: IpcDeps) {
  const { collectionStore, historyStore, requestEngine, autoUpdaterService, oauthService, isAppPage } = deps;
  const handledChannels: string[] = [];
  /** Registers a handler that answers only the top frame of the app's own page. Every channel goes through here. */
  const handle = (channel: string, listener: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown): void => {
    ipcMain.handle(channel, (event, ...args) => {
      assertAppPageSender(event, isAppPage);
      return listener(event, ...args);
    });
    handledChannels.push(channel);
  };
  const updateSubscribers = new Map<Electron.WebContents, () => void>();
  const requestOperationCoordinator = new RequestOperationCoordinator({
    requestEngine,
    historyStore,
    // The window is looked up per request: it does not exist yet when these handlers are registered.
    resolveParentWindow: (sender) => BrowserWindow.fromWebContents(sender as unknown as Electron.WebContents) ?? undefined,
  });

  const emitUpdateStatus = (state: WindowsAutoUpdaterState): void => {
    const status = toRendererUpdateStatus(state);
    for (const [sender, removeSubscriber] of updateSubscribers) {
      if (sender.isDestroyed()) {
        removeSubscriber();
        continue;
      }
      try {
        sender.send('update:status', status);
      } catch {
        removeSubscriber();
      }
    }
  };

  autoUpdaterService.on('state', emitUpdateStatus);

  const checkForUpdate = async (): Promise<UpdateStatus> => {
    return toRendererUpdateStatus(await autoUpdaterService.checkForUpdates());
  };
  handle('update:check', checkForUpdate);

  const applyUpdate = async (): Promise<UpdateStatus> => {
    try {
      autoUpdaterService.applyDownloadedUpdate();
    } catch (error: unknown) {
      const state = autoUpdaterService.getState();
      if (state.kind === 'error' && state.stage === 'install') {
        return toRendererUpdateStatus(state);
      }
      return {
        kind: 'error',
        currentVersion: state.currentVersion,
        stage: 'install',
        message: sanitizeUpdateErrorMessage(error instanceof Error ? error.message : String(error)),
        retryable: false,
      } satisfies UpdateStatus;
    }
    return toRendererUpdateStatus(autoUpdaterService.getState());
  };
  handle('update:apply', applyUpdate);

  const subscribeToUpdates = (event: Electron.IpcMainEvent) => {
    if (!isAppPageSender(event, isAppPage)) return;
    const sender = event.sender;
    updateSubscribers.get(sender)?.();

    const removeSubscriber = () => {
      if (updateSubscribers.get(sender) !== removeSubscriber) return;
      updateSubscribers.delete(sender);
      sender.removeListener('destroyed', removeSubscriber);
    };

    updateSubscribers.set(sender, removeSubscriber);
    sender.once('destroyed', removeSubscriber);
    sender.send('update:status', toRendererUpdateStatus(autoUpdaterService.getState()));
  };
  ipcMain.on('update:subscribe', subscribeToUpdates);

  const unsubscribeFromUpdates = (event: Electron.IpcMainEvent) => {
    if (!isAppPageSender(event, isAppPage)) return;
    updateSubscribers.get(event.sender)?.();
  };
  ipcMain.on('update:unsubscribe', unsubscribeFromUpdates);

  // ─── Request Execution ──────────────────────────────────────
  handle('request:send', (event, payload: RequestOperationPayload) => {
    return requestOperationCoordinator.send(event, payload);
  });

  handle('request:cancel', (event, operationId: string) => {
    return requestOperationCoordinator.cancel(event, operationId);
  });

  // ─── OAuth token lifecycle ────────────────────────────────────
  const oauthInput = (payload: OAuthBindingPayload): OAuthBindingInput => validateOAuthPayload(payload);
  handle('oauth:status', (_event, payload: OAuthBindingPayload): OAuthTokenStatus => oauthService.status(oauthInput(payload)));
  handle('oauth:start', (event, payload: OAuthBindingPayload): Promise<OAuthTokenStatus> => {
    const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    return oauthService.start(oauthInput(payload), window ?? undefined);
  });
  handle('oauth:refresh', async (_event, payload: OAuthBindingPayload): Promise<OAuthTokenStatus> => {
    await oauthService.refresh(oauthInput(payload));
    return oauthService.status(oauthInput(payload));
  });
  handle('oauth:clear', async (_event, payload: OAuthBindingPayload): Promise<OAuthTokenStatus> => oauthService.clear(oauthInput(payload)));
  handle('oauth:cancel', async (_event, payload: OAuthBindingPayload): Promise<OAuthTokenStatus> => oauthService.cancel(oauthInput(payload)));

  // ─── Request outputs (metadata only; values never cross IPC) ──
  handle('outputs:status', (_event, payload: OutputsStatusPayload): Promise<RequestOutputStatus> => {
    const { requestId, environmentId } = validateOutputsPayload(payload);
    return requestEngine.getOutputStatus(requestId, environmentId);
  });
  handle('outputs:clear', (_event, payload: OutputsClearPayload): void => {
    requestEngine.clearOutputs(validateOutputsPayload(payload).requestId);
  });
  handle('outputs:refresh', (_event, payload: OutputsStatusPayload): Promise<RequestOutputStatus> => {
    const { requestId, environmentId } = validateOutputsPayload(payload);
    return requestEngine.refreshOutputs(requestId, environmentId);
  });
  handle('outputs:cancel-refresh', (_event, payload: OutputsClearPayload): void => {
    requestEngine.cancelOutputRefresh(validateOutputsPayload(payload).requestId);
  });

  handle('clipboard:import-curl', async () => {
    const curlText = (await clipboard.readText()).trim();
    if (!curlText) {
      throw new Error('Clipboard is empty.');
    }
    return buildRequestFromCurl(curlText, createId);
  });

  handle('request:copy-as-curl', async (_event, payload: CopyCurlPayload): Promise<CurlExportResult> => {
    try {
      const { command, warnings, sensitive } = await requestEngine.exportCurl(payload);
      if (sensitive && !payload.confirmSensitive) {
        return { copied: false, requiresConfirmation: true, message: 'This command includes secret values. Copy it only if the clipboard can hold them.' };
      }
      await clipboard.writeText(command);
      return { copied: true, warnings };
    } catch (error) {
      return { copied: false, message: error instanceof Error && error.message ? error.message : 'Could not build the cURL command.' };
    }
  });

  handle('collection:export-file', (event, id?: string) => {
    return exportCollectionToFile(event.sender, collectionStore, id);
  });

  handle('collection:import-file', (event) => {
    return importCollectionFromFile(event.sender, collectionStore);
  });

  handle('response:save-as', (event, payload: ResponseFileActionPayload) => {
    return saveResponseAs(event.sender, payload);
  });

  handle('response:open-external', (_event, payload: ResponseFileActionPayload) => {
    return openResponseExternally(payload);
  });

  // ─── Collections ────────────────────────────────────────────
  handle('collection:list', async () => {
    return collectionStore.listAll();
  });

  handle('collection:create', async (_event, data) => {
    return collectionStore.create(data);
  });

  handle('collection:update', async (_event, id, data) => {
    return collectionStore.update(id, data);
  });

  handle('collection:delete', async (_event, id) => {
    return collectionStore.delete(id);
  });

  handle('collection:duplicate', async (_event, id) => {
    return collectionStore.duplicate(id);
  });

  handle('collection:move-request', async (_event, data: CollectionMoveRequestPayload) => {
    return collectionStore.moveRequest(data);
  });

  handle('collection:reorder', async (_event, data) => {
    return collectionStore.reorder(data);
  });

  handle('collection:export', async (_event, id) => {
    return collectionStore.export(id);
  });

  handle('collection:import', async (_event, data) => {
    return collectionStore.import(data);
  });

  // ─── Environments ───────────────────────────────────────────
  handle('env:list', async () => {
    return collectionStore.listEnvironments();
  });

  handle('env:create', async (_event, data) => {
    return collectionStore.createEnvironment(data);
  });

  handle('env:update', async (_event, id, data) => {
    return collectionStore.updateEnvironment(id, data);
  });

  handle('env:delete', async (_event, id) => {
    return collectionStore.deleteEnvironment(id);
  });

  handle('env:switch', async (_event, id) => {
    return collectionStore.switchEnvironment(id);
  });

  handle('env:storage-status', async () => {
    return collectionStore.getStorageStatus();
  });

  // The environment each window has open in its editor. A masked value is revealed for that environment only,
  // so the reveal call does not answer for every environment at any time.
  const editingEnvironment = new WeakMap<Electron.WebContents, string>();
  const clearsOnNavigation = new WeakSet<Electron.WebContents>();

  handle('env:set-editing', (event, environmentId: unknown) => {
    const sender = event.sender;
    if (environmentId === null) {
      editingEnvironment.delete(sender);
      return;
    }
    if (typeof environmentId !== 'string' || environmentId.length === 0 || environmentId.length > 256) {
      throw new Error('Invalid environment ID.');
    }
    editingEnvironment.set(sender, environmentId);
    if (!clearsOnNavigation.has(sender)) {
      clearsOnNavigation.add(sender);
      // A reloaded page starts with the editor closed.
      sender.on('did-navigate', () => { editingEnvironment.delete(sender); });
    }
  });

  handle('env:reveal-secret', async (event, payload: EnvRevealSecretPayload) => {
    if (!payload || typeof payload.environmentId !== 'string' || typeof payload.key !== 'string') {
      throw new Error('Invalid reveal request.');
    }
    if (editingEnvironment.get(event.sender) !== payload.environmentId) {
      throw new Error('A masked value can be shown only while its environment is open in the editor.');
    }
    return collectionStore.revealSecret(payload.environmentId, payload.key);
  });

  handle('env:migrate-secrets', async (_event, payload: EnvMigrateSecretsPayload) => {
    if (!payload || typeof payload.environmentId !== 'string' || (payload.key !== undefined && typeof payload.key !== 'string')) {
      throw new Error('Invalid migration request.');
    }
    return collectionStore.migrateSecrets(payload.environmentId, payload.key);
  });

  // ─── History ────────────────────────────────────────────────
  handle('history:list', async (_event, filters) => {
    return historyStore.list(filters);
  });

  handle('history:get', async (_event, id: string) => {
    try {
      const row = await historyStore.getEntry(id);
      return row ? projectHistoryEntryForIpc(row) : null;
    } catch (error: unknown) {
      if (error instanceof HistoryDetailError) throw error;
      throw new HistoryDetailError('History entry could not be read.');
    }
  });

  handle('history:clear', async () => {
    return historyStore.clear();
  });

  // ─── Settings ───────────────────────────────────────────────
  handle('settings:get', async () => {
    return collectionStore.getSettings();
  });

  handle('settings:set', async (_event, data) => {
    return collectionStore.saveSettings(data);
  });

  return () => {
    autoUpdaterService.removeListener('state', emitUpdateStatus);
    for (const removeSubscriber of updateSubscribers.values()) removeSubscriber();
    for (const channel of handledChannels) ipcMain.removeHandler(channel);
    ipcMain.removeListener('update:subscribe', subscribeToUpdates);
    ipcMain.removeListener('update:unsubscribe', unsubscribeFromUpdates);
  };
}
