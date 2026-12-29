const START_TIMEOUT_MS = 1500;

export async function prepareSpeakerGate(createGate) {
  if (!createGate) return;
  const deadline = Date.now() + START_TIMEOUT_MS;
  let expired = false, timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => { expired = true; resolve(); }, START_TIMEOUT_MS);
  });
  const start = async () => {
    try {
      const gate = await createGate();
      if (!expired && Date.now() < deadline) return gate;
      gate?.abort();
    } catch {}
  };
  try { return await Promise.race([start(), timeout]); }
  finally { clearTimeout(timer); }
}
