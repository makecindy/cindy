export async function* splitJsonlLines(chunks: AsyncIterable<string>) {
  let pending = '';
  for await (const chunk of chunks) {
    let start = 0;
    for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
      const line = pending + chunk.slice(start, end);
      pending = '';
      start = end + 1;
      yield line.endsWith('\r')
        ? { line: line.slice(0, -1), endingBytes: 2 }
        : { line, endingBytes: 1 };
    }
    pending += chunk.slice(start);
  }
  if (pending) yield { line: pending, endingBytes: 0 };
}
