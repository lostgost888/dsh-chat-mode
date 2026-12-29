import { isForbiddenChatTool } from './tools.js'

export const name = 'chat-native-tool-executor'
export const inject = ['tools', 'loader']

export async function apply(ctx) {
  // The preset owns the selection. Never resolve a second host from this package.
  const { tools, loader } = ctx
  const has = method => typeof tools?.[method] === 'function'
  if (!['setRoot', 'getAll', 'get', 'register', 'restrict', 'guard'].every(has) || typeof loader?.import !== 'function') {
    throw new Error('对话模式缺少宿主工具隔离接口，拒绝挂载。')
  }
  const { NativeToolRegistry } = await loader.import('@deepseek-ai/dsh-tool-registry-native')
  const root = new NativeToolRegistry()
  if (!['register', 'include', 'get', 'getAll'].every(method => typeof root[method] === 'function')) {
    throw new Error('对话模式缺少完整的原生根注册表，拒绝挂载。')
  }
  const visible = tool => !isForbiddenChatTool(tool.name)
  // setRoot supplies scoped registrations and owns cleanup, including probe scopes.
  tools.setRoot({
    register: root.register.bind(root),
    include: root.include.bind(root),
    get(name, scope) {
      const definition = root.get(name, scope)
      return definition && visible(definition) ? definition : undefined
    },
    getAll: scope => root.getAll(scope).filter(visible),
  })
}
