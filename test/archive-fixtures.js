const id = '12345678-1234-1234-1234-123456789012'
const next = '87654321-4321-4321-4321-210987654321'
const read = command => ({ command, payload: command === 'show' ? { id } : command === 'recall' ? { query: 'project', top_k: 5 } : {} })
const update = { command: 'update', payload: { id, title: '项目验收已通过', content: '【前因】验收。【行为】核对。【后果】通过。' } }
const reply = ({ command, payload } = {}) => command === 'recall' ? { hits: [] }
  : command === 'prompt' ? { instructions: 'Complete engine policy' }
  : command === 'agent-config' ? { readonly: false, memory_off: false, workspace_mode: 'normal' }
  : { id: payload?.id ?? id, content: 'verified memory body' }
async function prime(memory) {
  for (const command of ['agent-config', 'recall', 'prompt', 'show']) await memory.run(read(command))
}

export { id, next, read, update, reply, prime }
