import { WebSocketServer, type WebSocket } from "ws";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Match } from "../src/multiplayer/Match";
import type { ClientMessage, ServerMessage } from "../src/multiplayer/protocol";
import { isClientMessage } from "../src/multiplayer/protocol";
import { sampleHeightBilinear } from "../src/render/heightfield";
import type { GeneratedAreaManifest } from "../src/types";

const port = Number(process.env.AEROCART_GAME_PORT ?? 8787);
const generatedRoot = process.env.AEROCART_CACHE_DIR ?? join(process.cwd(), "server", "data", "generated");
const match = new Match();
const peers = new Map<WebSocket, string>();
let nextPlayerId = 1;
let hostId: string | null = null;

const server = new WebSocketServer({ port, host: "0.0.0.0" });
server.on("connection", (socket) => {
  const playerId = `p${nextPlayerId++}`;
  peers.set(socket, playerId);
  if (!hostId) hostId = playerId;
  send(socket, { type: "welcome", playerId, host: playerId === hostId });
  sendSnapshot();

  socket.on("message", async (raw) => {
    let message: unknown;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return send(socket, { type: "error", message: "Некорректное сетевое сообщение" });
    }
    if (!isClientMessage(message)) return send(socket, { type: "error", message: "Неизвестная команда" });
    try {
      await handleMessage(playerId, message);
      sendSnapshot();
    } catch (error) {
      send(socket, { type: "error", message: error instanceof Error ? error.message : "Команда отклонена" });
    }
  });

  socket.on("close", () => {
    peers.delete(socket);
    match.removePlayer(playerId);
    if (hostId === playerId) {
      hostId = peers.values().next().value ?? null;
      match.reset();
    }
    sendSnapshot();
  });
});

setInterval(() => match.step(1 / 60), 1000 / 60);
setInterval(sendSnapshot, 1000 / 20);

console.log(`AEROCART LAN game server: ws://0.0.0.0:${port}`);

async function handleMessage(playerId: string, message: ClientMessage): Promise<void> {
  switch (message.type) {
    case "join":
      match.addPlayer(playerId, message.name, message.role, message.droneId);
      return;
    case "set-loadout":
      match.setLoadout(playerId, message.role, message.droneId);
      return;
    case "ready":
      match.setReady(playerId, message.ready);
      return;
    case "configure-match":
      if (playerId !== hostId) throw new Error("Только хост выбирает карту");
      match.setSurfaceAt(await loadMapSurface(message.mapId));
      match.configure(message.spawn, message.target);
      return;
    case "start":
      if (playerId !== hostId) throw new Error("Только хост запускает матч");
      match.start();
      return;
    case "controls":
      match.setControls(playerId, message.controls);
      return;
    case "defense-fire":
      match.fireDefense(playerId, message.targetPlayerId, message.weapon);
      return;
  }
}

async function loadMapSurface(mapId: string): Promise<(x: number, y: number) => number> {
  if (!/^[a-zA-Z0-9_-]+$/.test(mapId)) throw new Error("Некорректный идентификатор карты");
  const directory = join(generatedRoot, mapId);
  const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")) as GeneratedAreaManifest;
  const bytes = await readFile(join(directory, "heightmap.bin"));
  const heightmap = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  if (heightmap.length !== manifest.heightmap.width * manifest.heightmap.height) throw new Error("Повреждён heightmap карты");
  return (x, y) => sampleHeightBilinear(heightmap, manifest.heightmap.width, manifest.heightmap.height, manifest.bounds, x, y);
}

function sendSnapshot(): void {
  const message: ServerMessage = { type: "snapshot", snapshot: match.snapshot() };
  for (const socket of peers.keys()) send(socket, message);
}

function send(socket: WebSocket, message: ServerMessage): void {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
}
