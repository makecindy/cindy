export function routeSelectionGuidance(list: 'custom_routes' | 'customRoutes', field: 'model_group' | 'modelGroup'): string {
  return [
    `用户已配置自定义路由（${list}）。保留用户指定的模型、引擎或路由。未指定时，按任务用途匹配 ${list}[].name 与 note，传 ${field}: id。`,
    '先看输入和交付要求。看图或界面评审需要视觉能力，长文和跨文件分析需要足够的上下文。再按难度和影响选择，例行巡检或批量整理适合轻量路由，日常开发适合通用路由，复杂排障、架构设计或高影响审查适合深度推理路由。',
    '以用户对路由的说明为准，不假定固定名称或厂商。自动选型跳过明确不可用的路由，只有没有匹配路由时再挑具体模型。',
  ].join('');
}
