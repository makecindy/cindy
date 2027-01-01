const module = await import(process.env.CINDY_DOCX_PREVIEW_MODULE);
const { respondToDocxPreviewRequest } = module.default ?? module;

process.on('message', (message) => {
  void respondToDocxPreviewRequest(message).then((response) => {
    if (response) process.send(response);
  });
});
