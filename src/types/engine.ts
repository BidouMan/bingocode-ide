export interface EngineCommand {
  type: string
  id?: string
  data: Record<string, any>
}

export interface CreateCommand extends EngineCommand {
  type: 'CREATE'
  data: {
    image: string
    x: number
    y: number
    angle: number
    scale: number
    scale_x: number
    scale_y: number
    type: string
    layer: number
    /** 初始可见（编辑器「初始隐藏」；缺省 true） */
    visible?: boolean
    /** 同层内按脚底 Y 坐标排序（编辑器「Y轴排序」） */
    y_sort?: boolean
    vox: number
    voy: number
    raw_cw: number
    raw_ch: number
    sprite_dir?: string
    config?: any
    /** .bsf 精灵：帧在 sheet.png 中的 UV 区域 [x, y, w, h] */
    frame_rect?: number[]
  }
}

export interface UpdateCommand extends EngineCommand {
  type: 'UPDATE'
  data: {
    x: number
    y: number
    angle: number
    scale: number
    scale_x: number
    scale_y: number
    visible?: boolean
    layer?: number
    y_sort?: boolean
    image?: string
    hitbox?: number[] | null
    vox: number
    voy: number
    cw: number
    ch: number
    /** .bsf 精灵：帧在 sheet.png 中的 UV 区域 [x, y, w, h] */
    frame_rect?: number[]
  }
}

export interface DeleteCommand extends EngineCommand {
  type: 'DELETE'
}

export interface SayCommand extends EngineCommand {
  type: 'SAY'
  data: { text: string }
}

export interface CreateBatchCommand extends EngineCommand {
  type: 'CREATE_BATCH'
  data: {
    tiles: TileData[]
    tile_sets: TileSetData[]
    tile_size: number
  }
}

export interface UpdateBatchCommand extends EngineCommand {
  type: 'UPDATE_BATCH'
  data: {
    updates: Array<{
      id: string
      x: number
      y: number
      angle: number
      scale: number
      scale_x: number
      scale_y: number
      visible?: boolean
      layer: number
      hitbox?: number[] | null
      vox: number
      voy: number
      cw: number
      ch: number
      image?: string
      /** .bsf 精灵：帧在 sheet.png 中的 UV 区域 [x, y, w, h] */
      frame_rect?: number[]
    }>
  }
}

export interface TileData {
  id: string
  x: number
  y: number
  type: 'tile' | 'image'
  tile_id?: number
  tile_set_index?: number
  layer: number
  tile_size: number
  angle?: number
  scale?: number
  scale_x?: number
  scale_y?: number
  opacity?: number
  image_path?: string
}

export interface TileSetData {
  name: string
  image_path: string
  image?: string
  resource_type?: string
  tile_width: number
  tile_height: number
  collision_type?: string
  collision_enabled?: boolean
  tiles?: any[]
}

export interface CameraUpdateCommand extends EngineCommand {
  type: 'CAMERA_UPDATE'
  data: {
    x: number
    y: number
    limit_left?: number
    limit_right?: number
    limit_top?: number
    limit_bottom?: number
  }
}

export interface SceneUpdateCommand extends EngineCommand {
  type: 'SCENE_UPDATE'
  data: {
    width: number
    height: number
    world_bounds: {
      left: number
      top: number
      right: number
      bottom: number
    }
  }
}

export interface PlaySoundCommand extends EngineCommand {
  type: 'PLAY_SOUND'
  data: { sound: string; loop: boolean }
}

export interface StopSoundCommand extends EngineCommand {
  type: 'STOP_SOUND'
  data: { sound?: string }
}

export interface DrawTextCommand extends EngineCommand {
  type: 'DRAW_TEXT'
  data: {
    id: string
    text: string
    x: number
    y: number
    align: 'left' | 'center' | 'right'
    visible: boolean
  }
}

export interface DeleteTextCommand extends EngineCommand {
  type: 'DELETE_TEXT'
  data: { id: string }
}

export interface ScreenShakeCommand extends EngineCommand {
  type: 'SCREEN_SHAKE'
  data: { intensity: number; duration: number }
}

export interface FpsUpdateCommand extends EngineCommand {
  type: 'FPS_UPDATE'
  data: { fps: number }
}

/** 引擎逻辑耗时统计（每 0.5 秒一条，与 FPS 同频） */
export interface PerfStatsCommand extends EngineCommand {
  type: 'PERF_STATS'
  data: {
    /** 主循环一帧平均实际耗时（物理步进 + 用户代码 + 序列化 + 输出），不含末尾 sleep */
    logic_avg_ms: number
    /** 同一窗口内最慢一帧的耗时，用于暴露周期性卡顿 */
    logic_max_ms: number
  }
}

export interface PauseStateCommand extends EngineCommand {
  type: 'PAUSE_STATE'
  data: { paused: boolean }
}

export interface UICommandCommand extends EngineCommand {
  type: 'UI_COMMAND'
  data: { visible: boolean }
}

export interface ShowCollisionCommand extends EngineCommand {
  type: 'SHOW_COLLISION'
  data: { visible: boolean }
}

/** 引擎初始化完成（角色/地图等全部建好、主循环即将开始）：用于结束启动加载页 */
export interface GameReadyCommand extends EngineCommand {
  type: 'GAME_READY'
  data: Record<string, never>
}

export type AnyEngineCommand =
  | CreateCommand
  | UpdateCommand
  | DeleteCommand
  | SayCommand
  | CreateBatchCommand
  | UpdateBatchCommand
  | CameraUpdateCommand
  | SceneUpdateCommand
  | PlaySoundCommand
  | StopSoundCommand
  | DrawTextCommand
  | DeleteTextCommand
  | ScreenShakeCommand
  | FpsUpdateCommand
  | PerfStatsCommand
  | PauseStateCommand
  | UICommandCommand
  | ShowCollisionCommand
  | GameReadyCommand

export type InputEventType =
  | 'K_DOWN'
  | 'K_UP'
  | 'M_DOWN'
  | 'M_UP'
  | 'M_MOVE'

export interface InputEvent {
  type: InputEventType
  data: string
}
