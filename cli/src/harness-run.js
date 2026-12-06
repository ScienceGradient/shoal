// One local invocation per turn. Keep the client's own approval and sandbox settings.
const prefixes = {
  'claude-code': ['-p', '--output-format', 'json'],
  codex: ['exec', '--json', '--sandbox', 'workspace-write'],
  'gemini-cli': ['-p'],
  'qwen-code': ['-p'],
  cursor: ['-p'],
  antigravity: ['-p'],
  copilot: ['-s', '-p'],
  opencode: ['run', '--format', 'json'],
  kimi: ['--quiet', '-p'],
  hermes: ['-z'],
  pi: ['-p'],
  omp: ['-p'],
  grokbuild: ['-p'],
  mcode: ['exec'],
  dsh: ['--profile', 'headless'],
  openclaw: ['agent', 'exec'],
  amp: ['-x'],
  goose: ['run', '--text'],
  cline: ['--json'],
  kiro: ['chat', '--no-interactive'],
  trae: ['-p'],
}

export function turnArgs(client, prompt, selecting = false) {
  if (selecting && client === 'codex')
    return [
      'exec',
      '--skip-git-repo-check',
      '--json',
      '--sandbox',
      'read-only',
      prompt,
    ]
  if (selecting && client === 'claude-code')
    return ['-p', '--tools', '', '--output-format', 'json', prompt]
  if (client === 'qwen-code' || client === 'gemini-cli')
    return ['--output-format', 'stream-json', '-p', prompt]
  if (!prefixes[client]) throw new Error('Unknown local harness.')
  return [...prefixes[client], prompt]
}

export function fallbackUnit(client) {
  return [
    'claude-code',
    'codex',
    'qwen-code',
    'gemini-cli',
    'opencode',
  ].includes(client)
    ? 'tokens'
    : 'calls'
}

function count(n) {
  if (!Number.isSafeInteger(n) || n < 0)
    throw new Error('Missing token receipt.')
  return n
}

export function receipt(client, out) {
  if (fallbackUnit(client) === 'calls' && client !== 'cline')
    return { text: out.trim(), tokens: null }
  const events = out
    .trim()
    .split('\n')
    .flatMap((line) => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
  if (client === 'cline')
    return {
      text: events.findLast((e) => e.type === 'run_result')?.text || '',
      tokens: null,
    }
  if (client === 'opencode') {
    const steps = events
      .filter((e) => e.type === 'step_finish')
      .map((e) => e.part.tokens)
    if (!steps.length || events.some((e) => e.type === 'error'))
      throw new Error('Missing completion receipt.')
    const tokens = steps.reduce(
      (n, u) =>
        n +
        (u.total == null
          ? count(u.input) +
            count(u.output) +
            count(u.reasoning) +
            count(u.cache?.read) +
            count(u.cache?.write)
          : count(u.total)),
      0,
    )
    return {
      text: events
        .filter((e) => e.type === 'text')
        .map((e) => e.part.text)
        .join(''),
      tokens,
    }
  }
  let result = events.findLast((e) => e.type === 'result' && !e.is_error)
  if (client === 'gemini-cli') {
    if (result?.status !== 'success')
      throw new Error('Gemini turn did not complete.')
    return {
      tokens: count(result.stats?.total_tokens),
      text: events
        .filter((e) => e.type === 'message' && e.role === 'assistant')
        .map((e) => e.content)
        .join(''),
    }
  }
  if (client === 'codex')
    result = events.findLast((e) => e.type === 'turn.completed')
  const u = result?.usage
  return {
    tokens:
      count(u?.input_tokens) +
      count(u?.output_tokens) +
      count(u?.cache_creation_input_tokens ?? 0) +
      count(u?.cache_read_input_tokens ?? 0),
    text:
      client === 'codex'
        ? events.findLast((e) => e.item?.type === 'agent_message')?.item.text
        : result?.result,
  }
}
