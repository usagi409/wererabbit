import { createServer } from "node:http";
import { WebSocketServer } from "ws";

const PORT = process.env.PORT || 10000;

const server = createServer((req, res) => {
  res.writeHead(200, {
    "Content-Type": "text/plain; charset=utf-8"
  });
  res.end("OK\n");
});

const wss = new WebSocketServer({ server });

wss.on("connection", (ws) => {
  console.log("connected");

  ws.send(JSON.stringify({
    type: "hello",
    message: "Render WebSocket接続OK"
  }));

  ws.on("message", (raw) => {
    console.log("received:", raw.toString());
    ws.send(raw.toString());
  });
});

server.listen(PORT, () => {
  console.log("listening on", PORT);
});
