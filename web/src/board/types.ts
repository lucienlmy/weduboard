// 白板数据模型。所有坐标均为「世界坐标」（与缩放、平移、屏幕像素无关）。

export interface Vec {
  x: number;
  y: number;
}

export interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** 点：[x, y, pressure]，pressure ∈ [0,1]。 */
export type StrokePoint = [number, number, number];

export interface StrokeEl {
  id: string;
  kind: 'stroke';
  points: StrokePoint[];
  color: string;
  /** 世界坐标下的基础笔宽 */
  size: number;
  /** true 表示使用设备真实压感；false 表示用速度模拟笔锋 */
  pressure: boolean;
  createdAt: number;
}

export type ShapeKind = 'line' | 'arrow' | 'rect' | 'ellipse';

export interface ShapeEl {
  id: string;
  kind: ShapeKind;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  size: number;
  createdAt: number;
}

export interface TextEl {
  id: string;
  kind: 'text';
  x: number;
  y: number;
  /** 测量所得的世界坐标宽高 */
  w: number;
  h: number;
  text: string;
  color: string;
  fontSize: number;
  createdAt: number;
}

/**
 * 插图：只保存资源 id 与世界坐标矩形，图片本体（Blob）存在 IndexedDB 的 assets 库，
 * 这样撤销历史、自动保存的板书 JSON 里都不会出现 base64。
 */
export interface ImageEl {
  id: string;
  kind: 'image';
  x: number;
  y: number;
  /** 世界坐标宽高（等比缩放时保持 w/h = naturalW/naturalH） */
  w: number;
  h: number;
  assetId: string;
  /** 资源像素尺寸（已按 EXIF 方向转正、已压缩后的尺寸） */
  naturalW: number;
  naturalH: number;
  createdAt: number;
  /** AI 图（原题配图 / 手绘转图）：绘图描述与核对信息，可再次调整 */
  figure?: import('../figures/ai/boardFigure').BoardFigureMeta;
}

export interface CreationEl {
  id: string;
  kind: 'creation';
  versionId: string;
  sourceCardId?: string;
  assetId?: string;
  title?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  createdAt: number;
}
export type ResizableEl = ImageEl | CreationEl;
export type BoardElement = CreationEl | StrokeEl | ShapeEl | TextEl | ImageEl;

export interface Viewport {
  /** 屏幕左上角对应的世界坐标 */
  x: number;
  y: number;
  zoom: number;
}

export type Tool =
  | 'pen'
  | 'eraser'
  | 'select'
  | 'lasso'
  | 'line'
  | 'arrow'
  | 'rect'
  | 'ellipse'
  | 'text'
  | 'hand';

export const SHAPE_TOOLS: readonly Tool[] = ['line', 'arrow', 'rect', 'ellipse'];

/** 叠加在画布上的提示框（例如 AI 选区来源、低置信区域） */
export interface Highlight {
  bbox: BBox;
  color: string;
  label?: string;
  dashed?: boolean;
}
