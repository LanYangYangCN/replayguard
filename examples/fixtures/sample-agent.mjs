import { readFileSync } from 'node:fs';
const stamp = new Date();            // 未受控时钟
const payload = JSON.stringify({ stamp });
const r = await fetch('https://example.com/api');  // 未受控网络
const local = readFileSync('./data.json', 'utf8'); // 未受控 IO
const jitter = Math.random();        // 受控熵（已接管）

export { stamp, payload, r, local, jitter };
