import type { InputActions } from "../types";

const PREVENT_DEFAULT_KEYS = new Set(["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);

export class KeyboardInput {
  private readonly pressed = new Set<string>();
  private readonly edgeActions = new Set<string>();
  private enabled = true;
  private pointerSteering = false;
  private pointerPitch = 0;
  private pointerTurn = 0;

  constructor(private readonly target: Window = window) {
    this.target.addEventListener("keydown", this.onKeyDown);
    this.target.addEventListener("keyup", this.onKeyUp);
    this.target.addEventListener("blur", this.onBlur);
    this.target.addEventListener("pointerdown", this.onPointerDown);
    this.target.addEventListener("pointermove", this.onPointerMove);
    this.target.addEventListener("pointerup", this.onPointerUp);
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.pressed.clear();
  }

  read(): InputActions {
    if (!this.enabled) return this.emptyActions();
    // Aircraft convention: W/↑ pushes the nose down, S/↓ pulls it up.
    const keyboardPitch = this.axis("KeyW", "KeyS") || this.axis("ArrowUp", "ArrowDown");
    const keyboardTurn = this.axis("KeyA", "KeyD") || this.axis("ArrowLeft", "ArrowRight");
    const fineYaw = this.axis("KeyQ", "KeyE");
    if (!this.pointerSteering) {
      this.pointerPitch *= 0.72;
      this.pointerTurn *= 0.72;
    }
    const actions: InputActions = {
      controls: {
        pitch: clampAxis(keyboardPitch + this.pointerPitch),
        roll: clampAxis(keyboardTurn * 0.96 + this.pointerTurn * 0.92),
        yaw: clampAxis(keyboardTurn * 0.34 + fineYaw * 0.72 + this.pointerTurn * 0.28),
        throttle: this.axis("ControlLeft", "ShiftLeft") || this.axis("ControlRight", "ShiftRight"),
      },
      dropCargo: this.consume("Space"),
      toggleCamera: this.consume("KeyC"),
      restart: this.consume("KeyR"),
      pause: this.consume("Escape"),
      firePrimary: this.consume("KeyF"),
      fireMissile: this.consume("Space"),
    };
    return actions;
  }

  destroy(): void {
    this.target.removeEventListener("keydown", this.onKeyDown);
    this.target.removeEventListener("keyup", this.onKeyUp);
    this.target.removeEventListener("blur", this.onBlur);
    this.target.removeEventListener("pointerdown", this.onPointerDown);
    this.target.removeEventListener("pointermove", this.onPointerMove);
    this.target.removeEventListener("pointerup", this.onPointerUp);
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (!this.enabled) return;
    if (PREVENT_DEFAULT_KEYS.has(event.code)) event.preventDefault();
    if (!event.repeat) this.edgeActions.add(event.code);
    this.pressed.add(event.code);
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    this.pressed.delete(event.code);
  };

  private readonly onBlur = (): void => {
    this.pressed.clear();
    this.edgeActions.clear();
    this.pointerSteering = false;
    this.pointerPitch = 0;
    this.pointerTurn = 0;
  };

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (!this.enabled || event.button !== 0 || !(event.target instanceof HTMLCanvasElement)) return;
    this.pointerSteering = true;
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (!this.pointerSteering) return;
    this.pointerTurn = clampAxis(this.pointerTurn + event.movementX * 0.0075);
    // Dragging down pulls the stick and raises the nose; dragging up dives.
    this.pointerPitch = clampAxis(this.pointerPitch + event.movementY * 0.0075);
  };

  private readonly onPointerUp = (): void => {
    this.pointerSteering = false;
  };

  private axis(negative: string, positive: string): number {
    return Number(this.pressed.has(positive)) - Number(this.pressed.has(negative));
  }

  private consume(code: string): boolean {
    const active = this.edgeActions.has(code);
    this.edgeActions.delete(code);
    return active;
  }

  private emptyActions(): InputActions {
    return {
      controls: { pitch: 0, roll: 0, yaw: 0, throttle: 0 },
      dropCargo: false,
      toggleCamera: false,
      restart: false,
      pause: false,
      firePrimary: false,
      fireMissile: false,
    };
  }
}

function clampAxis(value: number): number {
  return Math.max(-1, Math.min(1, value));
}
