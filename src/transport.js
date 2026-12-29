// Bind the last check to the same adapter generation as the host. A prepared
// stream can bypass adapter.stream(), and llm/stream middleware may await before
// it starts the prepared call. Never replay a call or mutate a frozen request.
export function createDispatchBoundary({ beforeHeader, beforeDispatch }) {
  const bindings = new Map()
  const providers = new Set()
  function bind(adapter) {
    const prepare = adapter.prepareCall
    const originalPrepare = Object.getOwnPropertyDescriptor(adapter, 'prepareCall')
    async function wrappedPrepare(provider, model, signal) {
      const call = await prepare.call(this, provider, model, signal)
      beforeHeader(signal, provider, model, adapter, active)
      return { model: call.model, stream: request => call.stream(beforeDispatch(request, active)) }
    }
    const active = () => bindings.has(adapter) && adapter.prepareCall === wrappedPrepare
    const dispose = () => {
      bindings.delete(adapter)
      if (adapter.prepareCall !== wrappedPrepare) return
      if (originalPrepare) Object.defineProperty(adapter, 'prepareCall', originalPrepare)
      else delete adapter.prepareCall
    }
    adapter.prepareCall = wrappedPrepare
    bindings.set(adapter, { active, dispose })
  }
  function ensure(llm, provider) {
    if (!(llm?.adapters instanceof Map)) return false
    const adapter = llm.adapters.get(provider)?.adapter
    if (typeof adapter?.stream !== 'function' || typeof adapter.prepareCall !== 'function') return false
    providers.add(provider)
    if (!bindings.has(adapter)) bind(adapter)
    return bindings.get(adapter).active()
  }
  function refresh(llm) {
    if (!(llm?.adapters instanceof Map)) return
    const current = new Set([...llm.adapters.values()].map(entry => entry.adapter))
    for (const [adapter, binding] of bindings) if (!current.has(adapter)) binding.dispose()
    // An adapter can be replaced between agent/pre-step and prepareCall.
    for (const provider of providers) ensure(llm, provider)
  }
  function dispose() {
    providers.clear()
    for (const binding of bindings.values()) binding.dispose()
  }
  return { ensure, refresh, dispose }
}
