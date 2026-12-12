var ExtensionPreprocessingJS = {
  run: function (args) {
    args.completionFunction({
      title: document.title || '',
      url: document.location.href,
      selection: String(window.getSelection() || ''),
    });
  },
};
