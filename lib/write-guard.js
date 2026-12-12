const deny = reason => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `Respire: ${reason}. Nothing was written by this hook. Memory writes are handled by the background worker at Stop after reading policy, candidates, and parent bodies; DO NOT force, clear a parent, or guess one.` } })

// Inspect direct literal commands only; this is not a shell or a sandbox for arbitrary scripts.
function words(command) {
  const tokens = []
  const substitutions = []
  let value = '', quote = '', active = false, dynamic = false, incomplete = false
  const flush = () => { if (active) tokens.push({ value, dynamic }); value = ''; active = false; dynamic = false }
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (ch === '$' && command[i + 1] === '(' && quote !== "'") {
      flush(); tokens.push({ value: '$(', operator: true }); substitutions.push({ quote, end: ')' }); quote = ''; i++; continue
    }
    if (!quote && ch === ')' && substitutions.at(-1)?.end === ')') {
      flush(); tokens.push({ value: ')', operator: true }); quote = substitutions.pop().quote; continue
    }
    if (ch === '`' && quote !== "'") {
      flush(); tokens.push({ value: '`', operator: true })
      if (!quote && substitutions.at(-1)?.end === '`') quote = substitutions.pop().quote
      else { substitutions.push({ quote, end: '`' }); quote = '' }
      continue
    }
    if (quote) {
      if (ch === quote) quote = ''
      else if (quote === '"' && ch === '\\' && /["\\$`]/.test(command[i + 1] ?? '')) { if (/[$`]/.test(command[i + 1])) dynamic = true; value += command[++i] }
      else { value += ch; if (quote === '"' && /[$`]/.test(ch)) dynamic = true }
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; active = true }
    else if (ch === '\\' && command[i + 1] && !/^[A-Za-z]:/.test(value)) { value += command[++i]; active = true }
    else if (/[\r\n;&|<>()]/.test(ch)) { flush(); tokens.push({ value: ch, operator: true }) }
    else if (/\s/.test(ch)) flush()
    else { value += ch; active = true; if (/[$`*?()[\]{}]/.test(ch)) dynamic = true }
  }
  incomplete = !!quote || !!substitutions.length
  flush()
  return { tokens, incomplete }
}

function afterRedirect(tokens, index) {
  let end = index
  if (/^(?:\d+|\*)$/.test(tokens[end]?.value ?? '') && tokens[end + 1]?.operator && ['>', '<'].includes(tokens[end + 1].value)) end++
  if (!tokens[end]?.operator || !['>', '<'].includes(tokens[end].value)) return index
  const operator = tokens[end++].value
  while (tokens[end]?.operator && tokens[end].value === operator) end++
  if (tokens[end]?.operator && tokens[end].value === '&') end++
  return Math.min(end + 1, tokens.length)
}

export async function guardWrite(event) {
  if (/^(?:functions\.)?mcp__.*__memory_(?:remember|update|attach|extract|forget|restore)$/.test(event.tool_name ?? '')) return deny('This structured MCP memory write cannot be verified against its target')
  if (!/^(?:functions\.)?(?:Bash|shell|exec_command|shell_command)$/.test(event.tool_name ?? '')) return {}
  const command = event.tool_input?.command ?? event.tool_input?.cmd
  if (typeof command !== 'string') return deny('The shell input cannot be inspected')
  const { tokens, incomplete } = words(command.trim())
  // Only literal curl reads are verifiable on mutable routes; scripts may imply a write.
  const paths = command.match(/[/\\]v1(?:[/\\][^\s'"`<>|;&)]*)?/gi) ?? []
  if (paths.some(path => {
    const normalized = new URL(path.replace(/\\/g, '/').replace(/\/+/g, '/'), 'http://runtime').pathname
    return /^\/v1\/memories(?:\W|$)/i.test(normalized) && !/^\/v1\/memories\/(?:recall|candidates|resolve)$/i.test(normalized)
  })) {
    let readOnly = !incomplete && /(?:^|[/\\])curl(?:\.exe)?$/i.test(tokens[0]?.value ?? '') &&
      tokens.every(token => !token.operator && !token.dynamic)
    for (let i = 1; readOnly && i < tokens.length; i++) {
      const value = tokens[i].value
      if (/^https?:\/\//i.test(value) || ['-s', '-S', '-sS', '-f', '-fsS', '-i', '-I', '--silent', '--show-error', '--fail', '--include', '--head', '-XGET', '-XHEAD', '--request=GET', '--request=HEAD'].includes(value)) continue
      if (['-X', '--request'].includes(value) && ['GET', 'HEAD'].includes(tokens[i + 1]?.value)) { i++; continue }
      if (['-H', '--header'].includes(value) && tokens[i + 1] && !tokens[i + 1].value.startsWith('@')) { i++; continue }
      readOnly = false
    }
    if (!readOnly) return deny('Direct shell HTTP memory writes cannot be verified; wait for the background worker at Stop')
  }
  for (let index = 0; index < tokens.length; index++) {
    if (index && !tokens[index - 1].operator) continue
    let binary = index
    while (true) {
      const redirected = afterRedirect(tokens, binary)
      if (redirected !== binary) binary = redirected
      else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[binary]?.value ?? '')) binary++
      else if (['env', 'command', 'exec', 'npx'].includes(tokens[binary]?.value)) {
        binary++
        while (['--', '-y', '--yes'].includes(tokens[binary]?.value)) binary++
      } else break
    }
    const shell = (tokens[binary]?.value ?? '').split(/[/\\]/).at(-1).replace(/\.exe$/i, '').toLowerCase()
    if (['sh', 'bash', 'dash', 'zsh', 'pwsh', 'powershell', 'cmd'].includes(shell)) {
      for (let code = binary + 1; code < tokens.length; code++) {
        const flag = tokens[code].value.toLowerCase()
        const codeFlag = ['sh', 'bash', 'dash', 'zsh'].includes(shell)
          ? /^-[a-z]*c[a-z]*$/.test(flag) : ['-command', '-commandwithargs', '-c', '/c', '/k'].includes(flag)
        if (codeFlag) {
          const source = ['pwsh', 'powershell', 'cmd'].includes(shell)
            ? tokens.slice(code + 1).map(token => token.value).join(' ') : tokens[code + 1]?.value
          if (source) {
            const result = await guardWrite({ ...event, tool_name: 'Bash', tool_input: { command: source } })
            if (result.hookSpecificOutput?.permissionDecision === 'deny') return result
          }
          break
        }
        if (['-executionpolicy', '-workingdirectory'].includes(flag)) code++
        else if (!['-noprofile', '-noninteractive', '-nologo', '-noexit', '-sta', '-mta', '-login', '--noprofile', '--norc', '--posix', '-i', '-l', '/d', '/s'].includes(flag)) break
      }
      continue
    }
    if (!/(?:^|[/\\])rsrs(?:\.cmd|\.exe|\.ps1)?$/i.test(tokens[binary]?.value ?? '')) continue
    let sub = binary + 1
    while (true) {
      const option = tokens[sub]?.value ?? ''
      const redirected = afterRedirect(tokens, sub)
      if (redirected !== sub) sub = redirected
      else if (['--client-only', '--json'].includes(option)) sub++
      else if (/^--(?:model-task-id|progress-id)=/.test(option)) sub++
      else if (['--model-task-id', '--progress-id'].includes(option)) sub += 2
      else break
    }
    if (['remember', 'update', 'attach', 'extract', 'forget', 'restore'].includes(tokens[sub]?.value)) return deny('Direct rsrs memory writes are not permitted; wait for the background worker at Stop')
  }
  return {}
}
