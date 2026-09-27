import WebSocket from 'ws';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import os from 'node:os';

export async function connect(url, { authToken } = {}) {
  const socket = new WebSocket(url, { maxPayload: 1_048_576, handshakeTimeout: 10_000 });
  await once(socket, 'open');
  // Keep errors observed after the initial handshake.
  socket.on('error', () => {});
  if (authToken) send(socket, { Authenticate: { token: authToken } });
  return socket;
}
export function send(socket, message) {
  if (socket.readyState !== WebSocket.OPEN) throw new Error('Connection closed');
  socket.send(JSON.stringify(message));
}

export class AiWorker {
  constructor({ id, adapter, gridUrl, authToken, requiredCapability = 'ai.chat' }) { Object.assign(this, { id, adapter, gridUrl, authToken, requiredCapability }); }
  async start() {
    const capabilities = await this.adapter.capabilities();
    if (!capabilities.includes(this.requiredCapability)) throw new Error(`Worker does not offer ${this.requiredCapability}`);
    this.socket = await connect(this.gridUrl, { authToken: this.authToken });
    this.socket.on('message', data => {
      try {
        const msg = JSON.parse(data);
        if (msg.CancelTask?.auction_id === this.active?.auction_id) this.controller?.abort();
        if (msg.LeaseAssignment) this.run(msg.LeaseAssignment).catch(error => console.error(this.id, error.message));
      } catch (error) { console.error(this.id, error.message); }
    });
    this.socket.on('close', () => this.controller?.abort());
    send(this.socket, { RegisterNode: {
      id: this.id, ram_mb: Math.floor(os.totalmem() / 1048576), vram_mb: 0,
      thread_count: os.availableParallelism(), is_webgpu_enabled: false,
      capabilities, affinity_hashes: [], verified_capacity: 0, owner_id: null,
    } });
    return this;
  }
  async run(lease) {
    if (this.active) throw new Error('Worker already reserved');
    this.active = lease;
    const controller = this.controller = new AbortController();
    let dataSocket;
    let result;
    try {
      dataSocket = await connect(lease.architect_address);
      dataSocket.on('close', () => controller.abort());
      const response = once(dataSocket, 'message', { signal: controller.signal });
      send(dataSocket, { ClaimTask: { auction_id: lease.auction_id, ticket: lease.ticket } });
      const [raw] = await response;
      const msg = JSON.parse(raw);
      if (msg.Error) throw new Error(msg.Error);
      const task = JSON.parse(msg.PostTask.payload);
      let sequence = 0;
      for await (const event of this.adapter.chat(task, { signal: controller.signal })) {
        send(dataSocket, { AiEvent: { auction_id: lease.auction_id, sequence: sequence++, ...event } });
        if (event.type === 'completed') result = event;
      }
      if (!result) throw new Error('Missing completion');
    } catch (error) {
      result = { type: controller.signal.aborted ? 'cancelled' : 'failed', error: error.message };
      if (dataSocket?.readyState === WebSocket.OPEN) send(dataSocket, { AiEvent: { auction_id: lease.auction_id, ...result } });
    } finally {
      dataSocket?.close();
      const payload = JSON.stringify(result);
      // Clear local reservation before the grid can send the next queued assignment.
      this.active = null;
      send(this.socket, { SubmitSolution: {
        auction_id: lease.auction_id, mission_id: lease.metadata?.find(([key]) => key === 'mission_id')?.[1] || lease.auction_id, worker_id: this.id,
        result_hash: createHash('sha256').update(payload).digest('hex'), payload,
        client_owner_id: null, metadata: [],
      } });
    }
  }
  async stop() { this.controller?.abort(); this.socket?.close(); await this.adapter.close?.(); }
}
