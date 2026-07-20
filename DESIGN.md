# Design System

## Direction

白天办公环境里的基础设施控制台：纸面般清晰的白色工作区、近黑绿色导航和少量鲜明青绿色操作色。整体克制、精确、紧凑，状态信息比装饰更突出。

## Color Strategy

Restrained。青绿色只用于主要操作、当前选择和成功状态，琥珀色只用于待付款、同步与到期提醒，红色只用于失败和危险动作。

```css
:root {
  --bg: oklch(1 0 0);
  --surface: oklch(0.975 0.004 170);
  --surface-strong: oklch(0.94 0.008 170);
  --ink: oklch(0.22 0.025 172);
  --muted: oklch(0.48 0.018 172);
  --brand: oklch(0.51 0.125 166);
  --brand-hover: oklch(0.45 0.12 166);
  --brand-soft: oklch(0.94 0.035 166);
  --warning: oklch(0.70 0.15 70);
  --warning-soft: oklch(0.95 0.04 75);
  --danger: oklch(0.56 0.19 25);
  --danger-soft: oklch(0.95 0.035 25);
  --border: oklch(0.89 0.008 170);
}
```

## Typography

使用系统无衬线字体栈 `Inter, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif`。正文 14px/1.55，表格和标签 13px，页面标题 24px，模块标题 16px。金额与域名启用等宽数字，字距保持 0。

## Shape And Spacing

基础间距为 4px，常用间距为 8、12、16、24 和 32px。按钮与输入框高度 36px，紧凑控件 32px。卡片圆角 8px，弹窗 10px，标签使用完全圆角。主要容器使用边框或浅色底，不叠加大范围阴影。

## Layout

桌面端采用 232px 固定侧栏与可滚动主工作区，内容最大宽度 1440px。总览使用非等宽布局：主要待办占更宽区域，经营指标作为紧凑横向数据带。移动端侧栏变为覆盖式导航，数据表转为带字段标签的列表，弹窗贴近视口边缘但保留 12px 安全距离。

## Components

- 导航：图标加文字，当前项使用品牌浅色背景与实心图标色。
- 按钮：primary、secondary、ghost、danger 四种语义；图标按钮必须有工具提示或可访问标签。
- 状态：徽标同时使用文字、图标和颜色，不依赖颜色单独传达。
- 表格：固定表头、紧凑行高、行级操作靠右，移动端显示字段名。
- 表单：标签置于控件上方，错误紧邻字段，必填只在需要时出现。
- 对话框：用于确认收款、下单和 DNS 记录编辑；删除使用明确对象名称。
- 通知：右上角短暂显示操作结果，不遮挡主要工作区。

## Motion

交互过渡为 160-220ms ease-out。仅用于导航切换、弹窗、抽屉、同步状态和通知；不编排页面入场动画。`prefers-reduced-motion: reduce` 时取消位移和过渡。
