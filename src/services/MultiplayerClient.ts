import type { ClientMessage, MatchSnapshot, ServerMessage } from "../multiplayer/protocol";
import type { ControlState, DroneId, PlayerRole, Vec3 } from "../types";

export interface MultiplayerHandlers {
  onWelcome: (playerId: string, host: boolean) => void;
  onSnapshot: (snapshot: MatchSnapshot) => void;
  onError: (message: string) => void;
  onConnection: (connected: boolean) => void;
}

export class MultiplayerClient {
  private socket: WebSocket | null = null;

  constructor(private readonly handlers: MultiplayerHandlers) {}

  connect(): void {
    if (this.socket && this.socket.readyState <= WebSocket.OPEN) return;
    const configured = import.meta.env.VITE_GAME_SERVER_URL?.trim();
    const url = configured || `${location.protocol === "https:" ? "wss" : "ws"}://${location.hostname}:8787`;
    this.socket = new WebSocket(url);
    this.socket.onopen = () => this.handlers.onConnection(true);
    this.socket.onclose = () => this.handlers.onConnection(false);
    this.socket.onerror = () => this.handlers.onError("Не удалось подключиться к LAN-хосту");
    this.socket.onmessage = (event) => this.receive(event.data);
  }

  disconnect(): void {
    this.socket?.close();
    this.socket = null;
  }

  join(name: string, role: PlayerRole, droneId: DroneId): void {
    this.send({ type: "join", name, role, droneId });
  }

  setLoadout(role: PlayerRole, droneId: DroneId): void {
    this.send({ type: "set-loadout", role, droneId });
  }

  setReady(ready: boolean): void {
    this.send({ type: "ready", ready });
  }

  configureMatch(mapId: string, spawn: Vec3, target: Vec3): void {
    this.send({ type: "configure-match", mapId, spawn, target });
  }

  start(): void {
    this.send({ type: "start" });
  }

  controls(controls: ControlState): void {
    this.send({ type: "controls", controls });
  }

  fire(targetPlayerId: string, weapon: "tracer" | "missile"): void {
    this.send({ type: "defense-fire", targetPlayerId, weapon });
  }

  private send(message: ClientMessage): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return this.handlers.onError("Нет соединения с LAN-хостом");
    this.socket.send(JSON.stringify(message));
  }

  private receive(data: unknown): void {
    try {
      const message = JSON.parse(String(data)) as ServerMessage;
      if (message.type === "welcome") this.handlers.onWelcome(message.playerId, message.host);
      else if (message.type === "snapshot") this.handlers.onSnapshot(message.snapshot);
      else if (message.type === "error") this.handlers.onError(message.message);
    } catch {
      this.handlers.onError("LAN-хост прислал некорректные данные");
    }
  }
}
