import { isPluginModelPickerRoute, type PluginModelPickerRoute } from './pluginModelPicker.js';

export const GHOST_FORM_TITLE_MAX_CHARS = 40;
export const GHOST_FORM_DESCRIPTION_MAX_CHARS = 300;
export const GHOST_FORM_LABEL_MAX_CHARS = 40;
export const GHOST_FORM_HINT_MAX_CHARS = 120;
export const GHOST_FORM_PLACEHOLDER_MAX_CHARS = 80;
export const GHOST_FORM_BUTTON_MAX_CHARS = 12;
export const GHOST_FORM_ACTION_CONFIRM_MAX_CHARS = 300;
export const GHOST_FORM_MAX_FIELDS = 12;
export const GHOST_FORM_MAX_ITEM_FIELDS = 8;
export const GHOST_FORM_MAX_OPTIONS = 50;
export const GHOST_FORM_OPTION_VALUE_MAX_CHARS = 512;
export const GHOST_FORM_OPTION_LABEL_MAX_CHARS = 60;
export const GHOST_FORM_TEXT_MAX_CHARS = 2000;
export const GHOST_FORM_TEXT_DEFAULT_MAX_CHARS = 200;
export const GHOST_FORM_LIST_MAX_ITEMS = 20;
export const GHOST_FORM_MIN_INTERVAL_MS = 1000;
export const GHOST_FORM_TIMEOUT_MS = 10 * 60 * 1000;

const FIELD_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
export const GHOST_FORM_ITEM_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const ACTION_ID_RE = /^[A-Za-z0-9_.:-]{1,32}$/;
export const GHOST_FORM_ACTION_ICONS = ['trash'] as const;
export type GhostFormActionIcon = (typeof GHOST_FORM_ACTION_ICONS)[number];

export interface GhostFormOption {
  value: string;
  label: string;
}

interface FieldBase {
  key: string;
  label: string;
  hint: string | null;
}

export interface GhostFormTextField extends FieldBase {
  type: 'text' | 'textarea';
  placeholder: string | null;
  required: boolean;
  maxLength: number;
}

export interface GhostFormSelectField extends FieldBase {
  type: 'select';
  placeholder: string | null;
  required: boolean;
  options: GhostFormOption[];
}

export interface GhostFormChoiceField extends FieldBase {
  type: 'choice';
  options: GhostFormOption[];
}

export interface GhostFormSwitchField extends FieldBase {
  type: 'switch';
}

export interface GhostFormModelField extends FieldBase {
  type: 'model';
  placeholder: string | null;
  clearLabel: string | null;
  allowRemote: boolean;
  required: boolean;
}

export type GhostFormLeafField =
  | GhostFormTextField
  | GhostFormSelectField
  | GhostFormChoiceField
  | GhostFormSwitchField
  | GhostFormModelField;

export interface GhostFormListField extends FieldBase {
  type: 'list';
  itemLabel: string;
  addText: string | null;
  maxItems: number;
  collapsed: boolean;
  fields: GhostFormLeafField[];
}

export type GhostFormField = GhostFormLeafField | GhostFormListField;

export type GhostFormLeafValue = string | boolean | PluginModelPickerRoute | null;
export type GhostFormListItem = Record<string, GhostFormLeafValue>;
export type GhostFormValues = Record<string, GhostFormLeafValue | GhostFormListItem[]>;

export interface GhostFormAction {
  id: string;
  text: string;
  danger: boolean;
  confirm: string | null;
  icon: GhostFormActionIcon | null;
}

export interface GhostFormSpec {
  title: string;
  description: string | null;
  fields: GhostFormField[];
  values: GhostFormValues;
  submitText: string | null;
  cancelText: string | null;
  action: GhostFormAction | null;
}

export type GhostPipeFormResult =
  | { ok: true; outcome: 'submit'; values: GhostFormValues }
  | { ok: true; outcome: 'cancel' }
  | { ok: true; outcome: 'action'; action: string }
  | {
      ok: false;
      errorCode:
        | 'PERMISSION_DENIED'
        | 'INVALID_REQUEST'
        | 'RATE_LIMITED'
        | 'BUSY'
        | 'UNAVAILABLE'
        | 'LIFECYCLE_INVALIDATED'
        | 'INTERNAL';
      message: string;
    };

export type GhostFormAnswer =
  | { outcome: 'submit'; values: unknown }
  | { outcome: 'cancel' }
  | { outcome: 'action' };

type Sanitize = (raw: string) => string;
type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function requiredText(raw: unknown, max: number, name: string, sanitize: Sanitize): Parsed<string> {
  if (typeof raw !== 'string') return { ok: false, message: `${name} 必须是字符串` };
  const text = sanitize(raw);
  if (!text) return { ok: false, message: `${name} 不能为空` };
  if (text.length > max) return { ok: false, message: `${name} 过长(上限 ${max} 字符)` };
  return { ok: true, value: text };
}

function optionalText(raw: unknown, max: number, name: string, sanitize: Sanitize): Parsed<string | null> {
  if (raw === undefined) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, message: `${name} 必须是字符串` };
  const text = sanitize(raw);
  if (!text) return { ok: true, value: null };
  if (text.length > max) return { ok: false, message: `${name} 过长(上限 ${max} 字符)` };
  return { ok: true, value: text };
}

function parseOptions(raw: unknown, name: string, sanitize: Sanitize): Parsed<GhostFormOption[]> {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, message: `${name}.options 必须是非空数组` };
  if (raw.length > GHOST_FORM_MAX_OPTIONS) return { ok: false, message: `${name}.options 最多 ${GHOST_FORM_MAX_OPTIONS} 项` };
  const options: GhostFormOption[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.value !== 'string') return { ok: false, message: `${name}.options 的每项须有字符串 value` };
    if (!item.value || item.value.length > GHOST_FORM_OPTION_VALUE_MAX_CHARS) {
      return { ok: false, message: `${name}.options 的 value 不能为空且不超过 ${GHOST_FORM_OPTION_VALUE_MAX_CHARS} 字符` };
    }
    if (options.some((o) => o.value === item.value)) return { ok: false, message: `${name}.options 的 value 重复` };
    const label = requiredText(item.label, GHOST_FORM_OPTION_LABEL_MAX_CHARS, `${name}.options.label`, sanitize);
    if (!label.ok) return label;
    options.push({ value: item.value, label: label.value });
  }
  return { ok: true, value: options };
}

function parseLeaf(raw: Record<string, unknown>, name: string, sanitize: Sanitize): Parsed<GhostFormLeafField> {
  const key = raw.key as string;
  const label = requiredText(raw.label, GHOST_FORM_LABEL_MAX_CHARS, `${name}.label`, sanitize);
  if (!label.ok) return label;
  const hint = optionalText(raw.hint, GHOST_FORM_HINT_MAX_CHARS, `${name}.hint`, sanitize);
  if (!hint.ok) return hint;
  const base = { key, label: label.value, hint: hint.value };
  if (raw.required !== undefined && typeof raw.required !== 'boolean') return { ok: false, message: `${name}.required 必须是布尔值` };
  switch (raw.type) {
    case 'text':
    case 'textarea': {
      const placeholder = optionalText(raw.placeholder, GHOST_FORM_PLACEHOLDER_MAX_CHARS, `${name}.placeholder`, sanitize);
      if (!placeholder.ok) return placeholder;
      let maxLength = GHOST_FORM_TEXT_DEFAULT_MAX_CHARS;
      if (raw.maxLength !== undefined) {
        if (!Number.isInteger(raw.maxLength) || (raw.maxLength as number) < 1 || (raw.maxLength as number) > GHOST_FORM_TEXT_MAX_CHARS) {
          return { ok: false, message: `${name}.maxLength 须是 1–${GHOST_FORM_TEXT_MAX_CHARS} 的整数` };
        }
        maxLength = raw.maxLength as number;
      }
      return { ok: true, value: { ...base, type: raw.type, placeholder: placeholder.value, required: raw.required === true, maxLength } };
    }
    case 'select': {
      const placeholder = optionalText(raw.placeholder, GHOST_FORM_PLACEHOLDER_MAX_CHARS, `${name}.placeholder`, sanitize);
      if (!placeholder.ok) return placeholder;
      const options = parseOptions(raw.options, name, sanitize);
      if (!options.ok) return options;
      return { ok: true, value: { ...base, type: 'select', placeholder: placeholder.value, required: raw.required === true, options: options.value } };
    }
    case 'choice': {
      const options = parseOptions(raw.options, name, sanitize);
      if (!options.ok) return options;
      if (options.value.length > 5) return { ok: false, message: `${name}.options 最多 5 项(更多用 select)` };
      if (options.value.some((o) => o.label.length > 12)) return { ok: false, message: `${name}.options 的 label 不超过 12 字符(更长用 select)` };
      return { ok: true, value: { ...base, type: 'choice', options: options.value } };
    }
    case 'switch':
      return { ok: true, value: { ...base, type: 'switch' } };
    case 'model': {
      const placeholder = optionalText(raw.placeholder, GHOST_FORM_PLACEHOLDER_MAX_CHARS, `${name}.placeholder`, sanitize);
      if (!placeholder.ok) return placeholder;
      const clearLabel = optionalText(raw.clearLabel, GHOST_FORM_PLACEHOLDER_MAX_CHARS, `${name}.clearLabel`, sanitize);
      if (!clearLabel.ok) return clearLabel;
      if (raw.allowRemote !== undefined && typeof raw.allowRemote !== 'boolean') {
        return { ok: false, message: `${name}.allowRemote 必须是布尔值` };
      }
      return {
        ok: true,
        value: {
          ...base,
          type: 'model',
          placeholder: placeholder.value,
          clearLabel: clearLabel.value,
          allowRemote: raw.allowRemote === true,
          required: raw.required === true,
        },
      };
    }
    default:
      return { ok: false, message: `${name}.type 不支持(text / textarea / select / choice / switch / model / list)` };
  }
}

function parseFields(raw: unknown, max: number, name: string, sanitize: Sanitize, allowList: boolean): Parsed<GhostFormField[]> {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, message: `${name} 必须是非空数组` };
  if (raw.length > max) return { ok: false, message: `${name} 最多 ${max} 个字段` };
  const fields: GhostFormField[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const at = `${name}[${i}]`;
    if (!isRecord(item)) return { ok: false, message: `${at} 必须是对象` };
    if (typeof item.key !== 'string' || !FIELD_KEY_RE.test(item.key) || item.key === 'id') {
      return { ok: false, message: `${at}.key 须以字母开头、只含字母数字下划线(≤32),且不能是 id` };
    }
    if (fields.some((f) => f.key === item.key)) return { ok: false, message: `${at}.key 重复` };
    if (item.type === 'list') {
      if (!allowList) return { ok: false, message: `${at}: 列表里不能再套列表` };
      const label = requiredText(item.label, GHOST_FORM_LABEL_MAX_CHARS, `${at}.label`, sanitize);
      if (!label.ok) return label;
      const hint = optionalText(item.hint, GHOST_FORM_HINT_MAX_CHARS, `${at}.hint`, sanitize);
      if (!hint.ok) return hint;
      const itemLabel = requiredText(item.itemLabel, GHOST_FORM_LABEL_MAX_CHARS, `${at}.itemLabel`, sanitize);
      if (!itemLabel.ok) return itemLabel;
      const addText = optionalText(item.addText, GHOST_FORM_LABEL_MAX_CHARS, `${at}.addText`, sanitize);
      if (!addText.ok) return addText;
      if (!Number.isInteger(item.maxItems) || (item.maxItems as number) < 1 || (item.maxItems as number) > GHOST_FORM_LIST_MAX_ITEMS) {
        return { ok: false, message: `${at}.maxItems 须是 1–${GHOST_FORM_LIST_MAX_ITEMS} 的整数` };
      }
      if (item.collapsed !== undefined && typeof item.collapsed !== 'boolean') {
        return { ok: false, message: `${at}.collapsed 必须是布尔值` };
      }
      const inner = parseFields(item.fields, GHOST_FORM_MAX_ITEM_FIELDS, `${at}.fields`, sanitize, false);
      if (!inner.ok) return inner;
      fields.push({
        type: 'list', key: item.key, label: label.value, hint: hint.value, itemLabel: itemLabel.value,
        addText: addText.value, maxItems: item.maxItems as number, collapsed: item.collapsed === true,
        fields: inner.value as GhostFormLeafField[],
      });
      continue;
    }
    const leaf = parseLeaf(item, at, sanitize);
    if (!leaf.ok) return leaf;
    fields.push(leaf.value);
  }
  return { ok: true, value: fields };
}

function cleanInput(raw: string, multiline: boolean, max: number): string {
  // eslint-disable-next-line no-control-regex
  let text = raw.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '');
  if (!multiline) text = text.replace(/\n/g, ' ');
  return text.length > max ? text.slice(0, max) : text;
}

function coerceLeaf(field: GhostFormLeafField, raw: unknown): GhostFormLeafValue {
  switch (field.type) {
    case 'text':
    case 'textarea':
      return typeof raw === 'string' ? cleanInput(raw, field.type === 'textarea', field.maxLength) : '';
    case 'select':
      return typeof raw === 'string' && field.options.some((o) => o.value === raw) ? raw : '';
    case 'choice':
      return typeof raw === 'string' && field.options.some((o) => o.value === raw) ? raw : field.options[0].value;
    case 'switch':
      return raw === true;
    case 'model': {
      if (!isPluginModelPickerRoute(raw)) return null;
      if (raw.agentDeviceId && !field.allowRemote) return null;
      return {
        ...(raw.agentDeviceId ? { agentDeviceId: raw.agentDeviceId } : {}),
        ...(raw.modelGroup ? { modelGroup: raw.modelGroup } : {}),
        agentKind: raw.agentKind,
        providerId: raw.providerId,
        model: raw.model,
        effort: raw.effort,
        fastMode: raw.fastMode,
      };
    }
  }
}

function coerceItem(fields: GhostFormLeafField[], raw: unknown): GhostFormListItem {
  const source = isRecord(raw) ? raw : {};
  const item: GhostFormListItem = {};
  if (typeof source.id === 'string' && GHOST_FORM_ITEM_ID_RE.test(source.id)) item.id = source.id;
  for (const field of fields) item[field.key] = coerceLeaf(field, source[field.key]);
  return item;
}

export function coerceGhostFormValues(fields: GhostFormField[], raw: unknown): GhostFormValues {
  const source = isRecord(raw) ? raw : {};
  const values: GhostFormValues = {};
  for (const field of fields) {
    if (field.type === 'list') {
      const items = Array.isArray(source[field.key]) ? (source[field.key] as unknown[]) : [];
      values[field.key] = items.slice(0, field.maxItems).map((item) => coerceItem(field.fields, item));
    } else {
      values[field.key] = coerceLeaf(field, source[field.key]);
    }
  }
  return values;
}

export function parseGhostFormRequest(raw: unknown, sanitize: Sanitize): Parsed<GhostFormSpec> {
  if (!isRecord(raw)) return { ok: false, message: 'form-request 载荷必须是对象' };
  const title = requiredText(raw.title, GHOST_FORM_TITLE_MAX_CHARS, 'title', sanitize);
  if (!title.ok) return title;
  const description = optionalText(raw.description, GHOST_FORM_DESCRIPTION_MAX_CHARS, 'description', sanitize);
  if (!description.ok) return description;
  const fields = parseFields(raw.fields, GHOST_FORM_MAX_FIELDS, 'fields', sanitize, true);
  if (!fields.ok) return fields;
  const submitText = optionalText(raw.submitText, GHOST_FORM_BUTTON_MAX_CHARS, 'submitText', sanitize);
  if (!submitText.ok) return submitText;
  const cancelText = optionalText(raw.cancelText, GHOST_FORM_BUTTON_MAX_CHARS, 'cancelText', sanitize);
  if (!cancelText.ok) return cancelText;
  if (raw.values !== undefined && !isRecord(raw.values)) return { ok: false, message: 'values 必须是对象' };
  let action: GhostFormAction | null = null;
  if (raw.action !== undefined) {
    if (!isRecord(raw.action)) return { ok: false, message: 'action 必须是对象' };
    if (typeof raw.action.id !== 'string' || !ACTION_ID_RE.test(raw.action.id)) {
      return { ok: false, message: 'action.id 须是 1–32 位字母数字或 _.:-' };
    }
    const text = requiredText(raw.action.text, GHOST_FORM_BUTTON_MAX_CHARS, 'action.text', sanitize);
    if (!text.ok) return text;
    if (raw.action.danger !== undefined && typeof raw.action.danger !== 'boolean') return { ok: false, message: 'action.danger 必须是布尔值' };
    const confirm = optionalText(raw.action.confirm, GHOST_FORM_ACTION_CONFIRM_MAX_CHARS, 'action.confirm', sanitize);
    if (!confirm.ok) return confirm;
    const icon = raw.action.icon;
    if (icon !== undefined && !(GHOST_FORM_ACTION_ICONS as readonly unknown[]).includes(icon)) {
      return { ok: false, message: `action.icon 只支持 ${GHOST_FORM_ACTION_ICONS.join(' / ')}` };
    }
    action = {
      id: raw.action.id, text: text.value, danger: raw.action.danger === true, confirm: confirm.value,
      icon: (icon as GhostFormActionIcon | undefined) ?? null,
    };
  }
  return {
    ok: true,
    value: {
      title: title.value,
      description: description.value,
      fields: fields.value,
      values: coerceGhostFormValues(fields.value, raw.values),
      submitText: submitText.value,
      cancelText: cancelText.value,
      action,
    },
  };
}

export function ghostFormMissingRequired(fields: GhostFormField[], values: GhostFormValues): string[] {
  const missing: string[] = [];
  const empty = (field: GhostFormLeafField, value: unknown) =>
    ((field.type === 'text' || field.type === 'textarea' || field.type === 'select') &&
      field.required &&
      (typeof value !== 'string' || !value.trim())) ||
    (field.type === 'model' &&
      field.required &&
      (!isPluginModelPickerRoute(value) || (!field.allowRemote && !!value.agentDeviceId)));
  for (const field of fields) {
    if (field.type === 'list') {
      const items = Array.isArray(values[field.key]) ? (values[field.key] as GhostFormListItem[]) : [];
      items.forEach((item, index) => {
        for (const inner of field.fields) if (empty(inner, item[inner.key])) missing.push(`${field.key}.${index}.${inner.key}`);
      });
    } else if (empty(field, values[field.key])) {
      missing.push(field.key);
    }
  }
  return missing;
}
