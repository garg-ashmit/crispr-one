// Smoke test of the S3 adapter against a real S3-compatible server (Garage): npx tsx tools/s3-smoke.ts <endpoint> <bucket> <key> <secret>
import { S3Store, objectKey } from '../src/storage/store.js';
const [endpoint, bucket, accessKey, secretKey] = process.argv.slice(2);
const s = new S3Store({ endpoint: endpoint!, region: 'garage', accessKey: accessKey!, secretKey: secretKey!, bucket: bucket!, forcePathStyle: true });
const key = objectKey('smoke');
await s.put(key, Buffer.from('hello'), 'image/webp');
const got = await s.get(key);
console.log('get:', got?.body.toString(), got?.contentType);
await s.delete(key);
console.log('after delete:', await s.get(key));
console.log('missing key:', await s.get('smoke/none/0000/00000000-0000-4000-8000-000000000000'));
