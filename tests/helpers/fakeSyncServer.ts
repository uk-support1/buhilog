/** サーバー（PHP）と同じ決まりで動く、試験用の置き場。fetch の代わりに渡す */
export function fakeSyncServer(token = 'tok') {
  const state: { version: number; envelope: unknown } = { version: 0, envelope: null };
  const calls: string[] = [];
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body.op);
    const reply = (o: unknown) => new Response(JSON.stringify(o), { status: 200 });
    if (body.token !== token) return reply({ ok: false, code: 'auth' });
    if (body.op === 'ping') return reply({ ok: true, version: state.version });
    if (body.op === 'get') return reply({ ok: true, version: state.version, envelope: state.envelope });
    if (body.op === 'put') {
      if (body.version !== state.version) return reply({ ok: false, code: 'conflict', version: state.version });
      state.version += 1;
      state.envelope = body.envelope;
      return reply({ ok: true, version: state.version });
    }
    return reply({ ok: false, code: 'bad-op' });
  }) as unknown as typeof fetch;
  return { fetchFn, state, calls };
}
