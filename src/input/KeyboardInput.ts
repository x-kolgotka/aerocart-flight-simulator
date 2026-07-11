import type { InputActions } from "../types";

const PREVENT_DEFAULT_KEYS = new Set(["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);

export class KeyboardInput {
  private readonly pressed = new Set<string>();
  private readonly edgeActions = new Set<string>();
  private enabled = true;

  constructor(private readonly target: Window = window) {
    this.target.addEventListener("keydown", this.onKeyDown);
    this.target.addEventListener("keyup", this.onKeyUp);
    this.target.addEventListener("blur", this.onBlur);
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.pressed.clear();
  }

  read(): InputActions {
    if (!this.enabled) return this.emptyActions();
    const actions: InputActions = {
      controls: {
        pitch: this.axis("KeyS", "KeyW"),
        roll: this.axis("KeyA", "KeyD"),
        yaw: this.axis("KeyQ", "KeyE"),
        throttle: this.axis("ControlLeft", "ShiftLeft") || this.axis("ControlRight", "ShiftRight"),
      },
      dropCargo: this.consume("Space"),
      toggleCamera: this.consume("KeyC"),
      restart: this.consume("KeyR"),
      pause: this.consume("Escape"),
    };
    return actions;
  }

  destroy(): void {
    this.target.removeEventListener("keydown", this.onKeyDown);
    this.target.removeEventListener("keyup", this.onKeyUp);
    this.target.removeEventListener("blur", this.onBlur);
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
    };
  }
}
