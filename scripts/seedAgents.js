import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { connectDB } from '../src/config/db.js';
import Agent from '../src/models/Agent.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_PATH = path.resolve(__dirname, '../../Ai_MALL_BACKEND/AIMALL-Backend/data/marketplace_agents.json');

async function main() {
  if (!fs.existsSync(DATA_PATH)) {
    console.error(`Seed file not found at ${DATA_PATH}`);
    process.exit(1);
  }
  await connectDB();
  const raw = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
  const list = Array.isArray(raw) ? raw : raw.agents || [];
  let upserted = 0;
  for (const item of list) {
    if (!item.slug && !item.agentName) continue;
    const slug = (item.slug || item.agentName).toLowerCase().replace(/[^a-z0-9]+/g, '-');
    await Agent.updateOne({ slug }, { $setOnInsert: { ...item, slug } }, { upsert: true });
    upserted++;
  }
  console.log(`✅ Seeded/verified ${upserted} agents`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

