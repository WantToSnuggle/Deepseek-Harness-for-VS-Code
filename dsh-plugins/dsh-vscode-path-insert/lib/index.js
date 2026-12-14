// dsh-vscode-path-insert host half: no-op.
//
// 全部逻辑在客户端：扩展把资源管理器选中的文件/文件夹路径经 webview 转发到
// DSH 页面，本插件的客户端半边用 DSH 的 composer 引用协议插入纯路径引用。
export const name = 'dsh-vscode-path-insert'

export const inject = []

export function apply(_ctx) {}
