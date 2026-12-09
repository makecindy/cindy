import {
  FEISHU_LOCAL_CAPABILITIES,
  FEISHU_LOCAL_MIN_VERSION,
  FEISHU_LOCAL_REQUIRED_SCOPES,
  a1RangeCovers,
  buildClearCellsArgs,
  buildReadCellsArgs,
  buildSetCellImageArgs,
  isValidImageRef,
  mapCliFailure,
  parseA1Cell,
  parseA1Range,
  parseCellValues,
  parseSetCellImageToken,
  rowHash,
  type A1Bounds,
  type FeishuLocalSheetRef,
} from './descriptor.js';
import type {
  FeishuLocalAuthState,
  FeishuLocalBinaryProbe,
  FeishuLocalCliResult,
  FeishuLocalError,
  FeishuLocalHostPort,
  FeishuLocalImageHandoff,
  FeishuLocalOperationBinding,
  FeishuLocalReasonCode,
  FeishuLocalResult,
  FeishuLocalStatus,
  FeishuLocalUpdateProbe,
} from './types.js';
import { decodeConfirmationToken, encodeConfirmationToken } from '../xdt-helper/_confirmation_token.js';

type CapabilityHint = 'sheet_image' | 'cell_clear' | 'any';

interface TargetInfo {
  local: boolean;
  target_device: string;
  device_id: string;
}

interface BaseStatus {
  deviceId: string;
  probe: FeishuLocalBinaryProbe;
  auth: FeishuLocalAuthState;
  update: FeishuLocalUpdateProbe | null;
  reasonCode: FeishuLocalReasonCode;
}

export interface FeishuLocalStatusInput {
  device_id?: string;
  capability_hint?: CapabilityHint;
  refresh_version?: boolean;
}

export interface FeishuLocalReadCellsInput {
  spreadsheet: string;
  sheet: FeishuLocalSheetRef;
  range: string;
  include?: readonly ('value' | 'formula' | 'style' | 'comment' | 'data_validation')[];
  device_id?: string;
}

export interface FeishuLocalSetCellImageInput {
  spreadsheet: string;
  sheet: FeishuLocalSheetRef;
  cell: string;
  row_range: string;
  expected_row_hash: string;
  image_ref: string;
  display_name?: string;
  device_id?: string;
  dry_run?: boolean;
  confirmation_token?: string;
  verify?: boolean;
}

export interface FeishuLocalClearCellsInput {
  spreadsheet: string;
  sheet: FeishuLocalSheetRef;
  range: string;
  row_range: string;
  expected_row_hash: string;
  scope?: 'content' | 'formats' | 'all';
  device_id?: string;
  dry_run?: boolean;
  confirmation_token?: string;
  confirm?: boolean;
  verify?: boolean;
}

export interface FeishuLocalConnectRequest {
  sessionId?: string;
  reauthorize?: boolean;
}

type ConfirmationPayload = Record<string, string>;
type SetCellImageResult = FeishuLocalResult<{
  preview?: { cell: string; row_range: string; image_ref: string };
  confirmation_token?: string;
  verified?: boolean;
  target_device: string;
}>;

class OperationOwnerChangedError extends Error {}

function error(reason_code: FeishuLocalReasonCode, message: string, target_device?: string): FeishuLocalError {
  return target_device === undefined
    ? { ok: false, reason_code, message }
    : { ok: false, reason_code, message, target_device };
}

function hasRequiredScopes(scopes: readonly string[]): boolean {
  return FEISHU_LOCAL_REQUIRED_SCOPES.every(scope => scopes.includes(scope));
}

const FORMAT_KEYS = ['style', 'format', 'textStyle', 'cellStyle', 'data_validation'] as const;

function isEmptyCell(cell: unknown): boolean {
  if (cell === null || cell === undefined || cell === '') return true;
  if (typeof cell === 'object' && !Array.isArray(cell)) {
    return Object.values(cell as Record<string, unknown>).every(value => isEmptyCell(value));
  }
  return false;
}

function isClearedValues(values: unknown[][]): boolean {
  return values.every(row => row.every(cell => {
    if (!cell || typeof cell !== 'object' || Array.isArray(cell)) return isEmptyCell(cell);
    return Object.entries(cell).every(([key, value]) =>
      FORMAT_KEYS.some(format => key === format) || isEmptyCell(value));
  }));
}

function hasVerifiableCells(values: unknown[][]): boolean {
  return values.length > 0 && values.some(row => Array.isArray(row) && row.length > 0);
}

function hasResidualFormats(values: unknown[][]): boolean {
  return values.some(row => row.some(cell => {
    if (!cell || typeof cell !== 'object' || Array.isArray(cell)) return false;
    const record = cell as Record<string, unknown>;
    return FORMAT_KEYS.some(key => {
      const value = record[key];
      return value !== null && value !== undefined &&
        (typeof value !== 'object' || Object.keys(value as Record<string, unknown>).length > 0);
    });
  }));
}

const IMAGE_CELL_TOKEN_KEYS = ['image_token', 'file_token', 'token'] as const;

function isImageCellType(value: unknown): boolean {
  return typeof value === 'string' && /^(?:embed-)?image$/i.test(value);
}

function matchesEmbeddedImage(cell: unknown, uploadToken: string, depth = 0): boolean {
  if (depth > 3 || !cell || typeof cell !== 'object' || Array.isArray(cell)) return false;
  const record = cell as Record<string, unknown>;
  if ((isImageCellType(record.type) || isImageCellType(record.kind)) &&
      IMAGE_CELL_TOKEN_KEYS.some(key => record[key] === uploadToken)) return true;
  if (Array.isArray(record.rich_text) &&
      record.rich_text.some(part => matchesEmbeddedImage(part, uploadToken, depth + 1))) return true;
  return ['value', 'image', 'embedImage', 'data'].some(key => matchesEmbeddedImage(record[key], uploadToken, depth + 1));
}

function samePayload(actual: ConfirmationPayload | null, expected: ConfirmationPayload): boolean {
  if (!actual) return false;
  return Object.keys(expected).every(key => actual[key] === expected[key]);
}

export class FeishuLocalRunner {
  constructor(private readonly port: FeishuLocalHostPort) {}

  private operationBinding(signal?: AbortSignal): FeishuLocalOperationBinding {
    signal?.throwIfAborted();
    const binding = this.port.bindOperation
      ? this.port.bindOperation()
      : { ownerKey: 'local', assertCurrent: () => {} };
    if (!binding) throw new OperationOwnerChangedError();
    const operation = signal ? {
      ownerKey: binding.ownerKey,
      assertCurrent: () => {
        binding.assertCurrent();
        signal.throwIfAborted();
      },
    } : binding;
    this.assertOperation(operation);
    return operation;
  }

  private assertOperation(operation: FeishuLocalOperationBinding): void {
    try {
      operation.assertCurrent();
    } catch {
      throw new OperationOwnerChangedError();
    }
  }

  private async guarded<T>(
    operation: FeishuLocalOperationBinding,
    task: () => Promise<T>,
  ): Promise<T> {
    this.assertOperation(operation);
    const result = await task();
    this.assertOperation(operation);
    return result;
  }

  private ownerError(targetDevice?: string): FeishuLocalError {
    return error('SETUP_REQUIRED', 'The Feishu Local CLI owner changed; retry the operation.', targetDevice);
  }

  private cancelledError(targetDevice?: string): FeishuLocalError {
    return error('CLI_FAILED', 'The Feishu request was cancelled; an already-started write cannot be confirmed.', targetDevice);
  }

  private async target(requested?: string): Promise<TargetInfo> {
    const device_id = await this.port.deviceId();
    const target_device = requested ?? device_id;
    return { local: !requested || requested === device_id, target_device, device_id };
  }

  private async readBaseStatus(
    refreshVersion: boolean,
    operation: FeishuLocalOperationBinding,
  ): Promise<BaseStatus> {
    const [deviceId, probe] = await Promise.all([
      this.port.deviceId(),
      this.port.probeBinary(operation),
    ]);
    const auth: FeishuLocalAuthState = probe.installed && probe.version_supported
      ? await this.guarded(operation, () => this.port.readAuth(operation))
      : { state: 'missing', identity_alias: null, scopes: [] };
    const update = refreshVersion ? await this.port.checkUpdate(operation) : null;
    let reasonCode: FeishuLocalReasonCode = 'OK';
    if (!probe.installed) reasonCode = 'LOCAL_CLI_NOT_INSTALLED';
    else if (!probe.version_supported) reasonCode = 'LOCAL_CLI_VERSION_UNSUPPORTED';
    else if (auth.reason_code === 'SETUP_REQUIRED' || auth.reason_code === 'SETUP_UNAVAILABLE' || auth.reason_code === 'CLI_FAILED'
      || auth.reason_code === 'LOCAL_CLI_VERSION_UNSUPPORTED' || auth.reason_code === 'LOCAL_CLI_NOT_INSTALLED') {
      reasonCode = auth.reason_code;
    }
    else if (auth.state === 'missing' || auth.state === 'expired') reasonCode = 'NOT_AUTHORIZED';
    else if (auth.state === 'scope_missing' || !hasRequiredScopes(auth.scopes)) reasonCode = 'SCOPE_MISSING';
    return { deviceId, probe, auth, update, reasonCode };
  }

  private async ensureReady(
    target: TargetInfo,
    operation: FeishuLocalOperationBinding,
  ): Promise<FeishuLocalError | null> {
    if (!target.local) return error('TARGET_DEVICE_UNAVAILABLE', 'Remote Feishu CLI execution is not available in this version.', target.target_device);
    const base = await this.guarded(operation, () => this.readBaseStatus(false, operation));
    if (base.reasonCode === 'OK') return null;
    const messages: Record<FeishuLocalReasonCode, string> = {
      OK: 'Ready.',
      PLUGIN_UNSUPPORTED_BUT_LOCAL_CLI_AVAILABLE: 'The plugin does not expose this operation, but the local CLI does.',
      LOCAL_CLI_NOT_INSTALLED: 'The local Feishu CLI is not installed.',
      LOCAL_CLI_VERSION_UNSUPPORTED: 'The local Feishu CLI version is outside the trusted range.',
      NOT_AUTHORIZED: 'The local Feishu CLI user authorization is missing or expired.',
      SCOPE_MISSING: 'The local Feishu CLI user token is missing a required scope.',
      TARGET_DEVICE_UNAVAILABLE: 'Remote Feishu CLI execution is not available.',
      ROW_CHANGED: 'The target row changed after the preview.',
      PATH_HANDOFF_REJECTED: 'The image handoff reference was rejected.',
      VERIFY_FAILED: 'The write could not be verified by readback.',
      CONFIRMATION_REQUIRED: 'A matching dry-run confirmation token is required.',
      INVALID_ARGS: 'The arguments are invalid.',
      CLI_FAILED: 'The local Feishu CLI command failed.',
      SETUP_REQUIRED: 'A native setup card is required.',
      SETUP_UNAVAILABLE: 'A native setup card is unavailable in this host.',
    };
    return error(base.reasonCode, messages[base.reasonCode], target.target_device);
  }

  private cliError(result: FeishuLocalCliResult, target_device: string): FeishuLocalError {
    if (result.reasonCode) return error(result.reasonCode, 'Feishu CLI command failed; raw output was withheld.', target_device);
    const mapped = mapCliFailure(result.stdout, result.stderr, result.exitCode);
    return error(mapped.reasonCode, mapped.message, target_device);
  }

  private async readValues(
    input: Pick<FeishuLocalReadCellsInput, 'spreadsheet' | 'sheet' | 'range' | 'include'>,
    target_device: string,
    operation: FeishuLocalOperationBinding,
    required?: A1Bounds,
  ): Promise<{ ok: true; values: unknown[][]; row_hash: string } | FeishuLocalError> {
    const result = await this.guarded(operation, () => this.port.runCli({
      argv: buildReadCellsArgs(input),
      withCredential: true,
      operation,
    }));
    if (!result.ok) return this.cliError(result, target_device);
    if (result.outputTruncated) {
      return error('CLI_FAILED', 'Feishu CLI output was truncated; raw output was withheld.', target_device);
    }
    const values = parseCellValues(result.stdout, input.range, required);
    if (values === null) {
      return error('CLI_FAILED', 'Feishu CLI returned incomplete or unparseable cell data; raw output was withheld.', target_device);
    }
    if (!hasVerifiableCells(values)) {
      return error('CLI_FAILED', 'Feishu CLI returned no verifiable cell values; raw output was withheld.', target_device);
    }
    return { ok: true, values, row_hash: rowHash(values) };
  }

  async status(input: FeishuLocalStatusInput = {}): Promise<FeishuLocalStatus | FeishuLocalError> {
    let target: TargetInfo | undefined;
    try {
      const operation = this.operationBinding();
      target = await this.guarded(operation, () => this.target(input.device_id));
      if (!target.local) {
        this.assertOperation(operation);
        return {
          ok: true,
          device_id: target.device_id,
          installed: false,
          binary_source: 'unavailable',
          version: null,
          min_supported_version: FEISHU_LOCAL_MIN_VERSION,
          version_supported: false,
          identity_alias: null,
          auth_state: 'missing',
          scopes: [],
          capabilities: FEISHU_LOCAL_CAPABILITIES,
          target_device: target.target_device,
          reason_code: 'TARGET_DEVICE_UNAVAILABLE',
        };
      }
      const base = await this.guarded(operation, () => this.readBaseStatus(input.refresh_version === true, operation));
      this.assertOperation(operation);
      const hint = input.capability_hint;
      const reason_code: FeishuLocalReasonCode = base.reasonCode === 'OK' && hint !== undefined
        ? 'PLUGIN_UNSUPPORTED_BUT_LOCAL_CLI_AVAILABLE'
        : base.reasonCode;
      return {
        ok: true,
        device_id: target.device_id,
        installed: base.probe.installed,
        binary_source: base.probe.binary_source,
        version: base.probe.version,
        min_supported_version: FEISHU_LOCAL_MIN_VERSION,
        version_supported: base.probe.version_supported,
        identity_alias: base.auth.identity_alias,
        auth_state: base.auth.state,
        scopes: base.auth.scopes,
        capabilities: FEISHU_LOCAL_CAPABILITIES,
        target_device: target.target_device,
        reason_code,
        ...(base.update?.latest_version ? { latest_version: base.update.latest_version } : {}),
      };
    } catch (error) {
      if (error instanceof OperationOwnerChangedError) return this.ownerError(target?.target_device);
      throw error;
    }
  }

  async readCells(input: FeishuLocalReadCellsInput): Promise<FeishuLocalResult<{
    values: unknown[][];
    row_hash: string;
    target_device: string;
  }>> {
    let target: TargetInfo | undefined;
    try {
      const operation = this.operationBinding();
      target = await this.guarded(operation, () => this.target(input.device_id));
      const ready = await this.guarded(operation, () => this.ensureReady(target!, operation));
      if (ready) return ready;
      const values = await this.guarded(operation, () => this.readValues(input, target!.target_device, operation));
      if (!values.ok) return values;
      this.assertOperation(operation);
      return {
        ok: true,
        reason_code: 'OK',
        values: values.values,
        row_hash: values.row_hash,
        target_device: target!.target_device,
      };
    } catch (error) {
      if (error instanceof OperationOwnerChangedError) return this.ownerError(target?.target_device);
      throw error;
    }
  }

  async setCellImage(input: FeishuLocalSetCellImageInput, signal?: AbortSignal): Promise<SetCellImageResult> {
    let target: TargetInfo | undefined;
    try {
      const operation = this.operationBinding(signal);
      target = await this.guarded(operation, () => this.target(input.device_id));
      try {
        return await this.setCellImageForTarget(input, target, operation);
      } finally {
        this.assertOperation(operation);
      }
    } catch (cause) {
      if (signal?.aborted) return this.cancelledError(target?.target_device);
      if (cause instanceof OperationOwnerChangedError) return this.ownerError(target?.target_device);
      throw cause;
    }
  }

  private async setCellImageForTarget(
    input: FeishuLocalSetCellImageInput,
    target: TargetInfo,
    operation: FeishuLocalOperationBinding,
  ): Promise<SetCellImageResult> {
    let handoff: FeishuLocalImageHandoff | undefined;
    try {
      const ready = await this.guarded(operation, () => this.ensureReady(target, operation));
      if (ready) return ready;
      if (!isValidImageRef(input.image_ref)) {
        return error('PATH_HANDOFF_REJECTED', 'image_ref must be a managed Cindy media reference.', target.target_device);
      }
      const rowBounds = parseA1Range(input.row_range);
      const cellBounds = parseA1Cell(input.cell);
      if (!rowBounds || !cellBounds || !a1RangeCovers(rowBounds, cellBounds)) {
        return error('INVALID_ARGS', 'row_range must cover the target cell; re-read the whole containing range.', target.target_device);
      }
      try {
        this.assertOperation(operation);
        handoff = await this.port.resolveImage(input.image_ref, operation);
        this.assertOperation(operation);
      } catch (cause) {
        if (cause instanceof OperationOwnerChangedError) throw cause;
        return error('PATH_HANDOFF_REJECTED', 'The managed image reference could not be handed off.', target.target_device);
      }
      const { cwd, relativePath } = handoff;
      const row = await this.guarded(operation, () => this.readValues({
        spreadsheet: input.spreadsheet,
        sheet: input.sheet,
        range: input.row_range,
      }, target.target_device, operation, cellBounds));
      if (!row.ok) return row;
      if (row.row_hash !== input.expected_row_hash) {
        return error('ROW_CHANGED', 'The target row changed after the preview.', target.target_device);
      }
      const payload: ConfirmationPayload = {
        spreadsheet: input.spreadsheet,
        sheet_id: input.sheet.sheet_id ?? '',
        sheet_name: input.sheet.sheet_name ?? '',
        cell: input.cell,
        row_range: input.row_range,
        expected_row_hash: input.expected_row_hash,
        image_ref: input.image_ref,
        display_name: input.display_name ?? '',
        device_id: target.device_id,
        owner_key: operation.ownerKey,
      };
      const purpose = 'set_cell_image';
      const dryRun = input.dry_run !== false;
      const argv = buildSetCellImageArgs({
        spreadsheet: input.spreadsheet,
        sheet: input.sheet,
        cell: input.cell,
        imagePath: relativePath,
        ...(input.display_name ? { displayName: input.display_name } : {}),
        dryRun,
      });
      if (dryRun) {
        const preview = await this.guarded(operation, () => this.port.runCli({ argv, cwd, withCredential: true, operation }));
        if (!preview.ok) return this.cliError(preview, target.target_device);
        return {
          ok: true,
          reason_code: 'OK',
          preview: { cell: input.cell, row_range: input.row_range, image_ref: input.image_ref },
          confirmation_token: encodeConfirmationToken(purpose, payload),
          target_device: target.target_device,
        };
      }
      const tokenPayload = input.confirmation_token
        ? decodeConfirmationToken<ConfirmationPayload>(purpose, input.confirmation_token,
          (value): value is ConfirmationPayload => !!value && typeof value === 'object' && !Array.isArray(value))
        : null;
      if (!samePayload(tokenPayload, payload)) {
        return error('CONFIRMATION_REQUIRED', 'A matching dry-run confirmation token is required.', target.target_device);
      }
      const write = await this.guarded(operation, () => this.port.runCli({ argv, cwd, withCredential: true, operation }));
      if (!write.ok) return this.cliError(write, target.target_device);
      let verified = false;
      if (input.verify !== false) {
        const uploadToken = write.outputTruncated ? null : parseSetCellImageToken(write.stdout);
        if (!uploadToken) {
          return error('VERIFY_FAILED', 'The image identity is missing from the write receipt; re-read the target cell before retrying.', target.target_device);
        }
        const readback = await this.guarded(operation, () => this.readValues({
          spreadsheet: input.spreadsheet,
          sheet: input.sheet,
          range: input.cell,
        }, target.target_device, operation));
        if (!readback.ok) return readback;
        if (!matchesEmbeddedImage(readback.values[0]?.[0], uploadToken)) {
          return error('VERIFY_FAILED', 'The target cell did not confirm the uploaded image; re-read it before retrying.', target.target_device);
        }
        verified = true;
      }
      return { ok: true, reason_code: 'OK', verified, target_device: target.target_device };
    } finally {
      if (handoff) await handoff.cleanup();
    }
  }

  async clearCells(input: FeishuLocalClearCellsInput, signal?: AbortSignal): Promise<FeishuLocalResult<{
    preview?: { range: string; row_range: string; scope: string };
    confirmation_token?: string;
    verified?: boolean;
    target_device: string;
  }>> {
    const targetBounds = parseA1Range(input.range);
    if (!targetBounds || targetBounds.firstRow === null || targetBounds.firstColumn === null) {
      return error('INVALID_ARGS', 'Use a bounded A1 range such as A85:K85 for clear_cells; whole-row and whole-column targets cannot be verified.', input.device_id);
    }
    let target: TargetInfo | undefined;
    try {
      const operation = this.operationBinding(signal);
      target = await this.guarded(operation, () => this.target(input.device_id));
      const ready = await this.guarded(operation, () => this.ensureReady(target!, operation));
      if (ready) return ready;
      const scope = input.scope ?? 'content';
      const dryRun = input.dry_run !== false;
      const rowBounds = parseA1Range(input.row_range);
      if (!rowBounds || !a1RangeCovers(rowBounds, targetBounds)) {
        return error('INVALID_ARGS', 'row_range must cover every target cell; re-read the whole containing range.', target!.target_device);
      }
      const row = await this.guarded(operation, () => this.readValues({
        spreadsheet: input.spreadsheet,
        sheet: input.sheet,
        range: input.row_range,
      }, target!.target_device, operation, targetBounds));
      if (!row.ok) return row;
      if (row.row_hash !== input.expected_row_hash) {
        return error('ROW_CHANGED', 'The target row changed after the preview.', target!.target_device);
      }
      const payload: ConfirmationPayload = {
        spreadsheet: input.spreadsheet,
        sheet_id: input.sheet.sheet_id ?? '',
        sheet_name: input.sheet.sheet_name ?? '',
        range: input.range,
        row_range: input.row_range,
        expected_row_hash: input.expected_row_hash,
        scope,
        device_id: target!.device_id,
        owner_key: operation.ownerKey,
      };
      const purpose = 'clear_cells';
      const argv = buildClearCellsArgs({
        spreadsheet: input.spreadsheet,
        sheet: input.sheet,
        range: input.range,
        scope,
        dryRun,
        confirmed: input.confirm === true,
      });
      if (dryRun) {
        const preview = await this.guarded(operation, () => this.port.runCli({ argv, withCredential: true, operation }));
        if (!preview.ok) return this.cliError(preview, target!.target_device);
        this.assertOperation(operation);
        return {
          ok: true,
          reason_code: 'OK',
          preview: { range: input.range, row_range: input.row_range, scope },
          confirmation_token: encodeConfirmationToken(purpose, payload),
          target_device: target!.target_device,
        };
      }
      const tokenPayload = input.confirmation_token
        ? decodeConfirmationToken<ConfirmationPayload>(purpose, input.confirmation_token,
          (value): value is ConfirmationPayload => !!value && typeof value === 'object' && !Array.isArray(value))
        : null;
      if (input.confirm !== true || !samePayload(tokenPayload, payload)) {
        return error('CONFIRMATION_REQUIRED', 'Clearing requires confirm=true and a matching dry-run confirmation token.', target!.target_device);
      }
      const write = await this.guarded(operation, () => this.port.runCli({ argv, withCredential: true, operation }));
      if (!write.ok) return this.cliError(write, target!.target_device);
      let verified = false;
      if (input.verify !== false) {
        const needsFormats = scope !== 'content';
        const readback = await this.guarded(operation, () => this.readValues({
          spreadsheet: input.spreadsheet,
          sheet: input.sheet,
          range: input.range,
          ...(needsFormats ? { include: ['style', 'data_validation'] as const } : {}),
        }, target!.target_device, operation));
        if (!readback.ok) return readback;
        if (!hasVerifiableCells(readback.values)) {
          return error('VERIFY_FAILED', 'The clear operation could not be verified by readback.', target!.target_device);
        }
        if (scope === 'formats') {
          if (hasResidualFormats(readback.values)) {
            return error('VERIFY_FAILED', 'The target range still contained cell formats after the clear operation.', target!.target_device);
          }
        } else {
          if (!isClearedValues(readback.values)) {
            return error('VERIFY_FAILED', 'The target range was not empty after the clear operation.', target!.target_device);
          }
          if (scope === 'all' && hasResidualFormats(readback.values)) {
            return error('VERIFY_FAILED', 'The target range still contained cell formats after the clear operation.', target!.target_device);
          }
        }
        verified = true;
      }
      this.assertOperation(operation);
      return { ok: true, reason_code: 'OK', verified, target_device: target!.target_device };
    } catch (error) {
      if (signal?.aborted) return this.cancelledError(target?.target_device);
      if (error instanceof OperationOwnerChangedError) return this.ownerError(target?.target_device);
      throw error;
    }
  }

  async connect(input: FeishuLocalConnectRequest): Promise<FeishuLocalResult<{ message: string }>> {
    try {
      const operation = this.operationBinding();
      if (!input.sessionId) {
        return error('SETUP_UNAVAILABLE', 'A native setup card is unavailable for this task.');
      }
      const result = await this.guarded(operation, () => this.port.requestSetup({
        sessionId: input.sessionId,
        reauthorize: input.reauthorize === true,
        operation,
      }));
      this.assertOperation(operation);
      if (result.ok) return { ok: true, reason_code: 'OK', message: 'Feishu Local CLI setup completed.' };
      return {
        ok: false,
        reason_code: result.reasonCode ?? 'SETUP_UNAVAILABLE',
        message: result.message ?? 'Feishu Local CLI setup is unavailable.',
      };
    } catch (error) {
      if (error instanceof OperationOwnerChangedError) return this.ownerError();
      throw error;
    }
  }
}
