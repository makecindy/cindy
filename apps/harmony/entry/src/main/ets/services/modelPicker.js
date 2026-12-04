export function missingPickerChannel(error) {
  return ['NOT_FOUND', 'CHANNEL_NOT_ALLOWED', 'DEVICE_LINK_CHANNEL_NOT_ALLOWED'].includes(error?.code);
}

export function selectedModel(option, model, provider) {
  return option.model === model && (!option.provider ||
    (provider ? option.provider === provider : !!option.activeSource));
}

export function modelControls(model) {
  const efforts = Array.isArray(model.efforts) ? model.efforts.filter(value => typeof value === 'string' && value) : [];
  const defaultEffort = efforts.includes(model.defaultEffort) ? model.defaultEffort :
    efforts.includes('medium') ? 'medium' : efforts[0] || '';
  return {
    efforts, defaultEffort, effortNames: model.effortDisplayNames,
    supportsFast: !!(model.supportsFastMode || model.supportsUltrafastMode),
    supportsUltrafast: !!model.supportsUltrafastMode, contextWindow: model.contextWindow
  };
}

// Saved parameters belong to a particular engine, connection and model. A catalog
// update can remove an effort or speed that was available when it was saved.
export function modelParameters(option, saved, current) {
  const efforts = option.efforts || [];
  const allowsEffort = value => !!value && efforts.includes(value);
  const allowsSpeed = value => value === false || (value === true && option.supportsFast) ||
    (value === 'ultrafast' && option.supportsUltrafast);
  const preset = {};
  if (allowsEffort(saved?.effort)) preset.effort = saved.effort;
  if (allowsSpeed(saved?.fastMode) && option.supportsFast) preset.fastMode = saved.fastMode;
  const effort = allowsEffort(current?.effort) ? current.effort :
    preset.effort ?? (allowsEffort(option.defaultEffort) ? option.defaultEffort : efforts[0] || '');
  const fastMode = allowsSpeed(current?.fastMode) ? current.fastMode : preset.fastMode ?? false;
  return { effort, fastMode, preset };
}
