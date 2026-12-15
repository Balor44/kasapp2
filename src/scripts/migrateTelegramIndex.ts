import 'dotenv/config';
import mongoose from 'mongoose';
import { UserModel } from '../models/User';

/**
 * Prepares the users collection for Telegram linking.
 *
 * The only schema change is additive: optional telegramId / telegramUsername /
 * telegramLinkedAt fields on the existing phone-keyed user, plus a sparse
 * unique index on telegramId (sparse so existing WhatsApp-only users without
 * the field never collide). No existing document needs rewriting.
 *
 *   npm run migrate:telegram              dry run: report duplicates + index state
 *   npm run migrate:telegram -- --apply   create the index
 *
 * Take a database backup first, as with the other migrations. Safe to re-run.
 */
async function main() {
  const apply = process.argv.includes('--apply');
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set.');
  await mongoose.connect(process.env.MONGODB_URI);

  const collection = UserModel.collection;

  const duplicates = await collection
    .aggregate([
      { $match: { telegramId: { $exists: true, $ne: null } } },
      { $group: { _id: '$telegramId', count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ])
    .toArray();

  if (duplicates.length > 0) {
    console.log(`${duplicates.length} telegramId value(s) are linked to more than one user. Resolve these by hand before creating the unique index:`);
    for (const dup of duplicates) console.log(`  telegramId=${dup._id} users=${dup.count}`);
    await mongoose.disconnect();
    process.exit(1);
  }
  console.log('No duplicate telegramId values.');

  const indexes = await collection.indexes();
  const existing = indexes.find((idx: any) => idx.key && idx.key.telegramId === 1);
  if (existing) {
    console.log(`telegramId index already exists (${existing.name}, unique=${Boolean(existing.unique)}, sparse=${Boolean(existing.sparse)}).`);
  } else if (apply) {
    await collection.createIndex({ telegramId: 1 }, { unique: true, sparse: true, name: 'telegramId_1' });
    console.log('Created sparse unique index telegramId_1.');
  } else {
    console.log('Dry run only. Re-run with --apply to create the sparse unique telegramId index.');
  }

  await mongoose.disconnect();
}

main().catch((e) => { console.error(e.message); process.exit(1); });
