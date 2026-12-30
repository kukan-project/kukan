/**
 * Create the bucket S3_BUCKET names on a local S3 (S3_ENDPOINT), unless it is
 * there already. For development and the E2E run; needs no Docker client.
 */

import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3'

const { S3_BUCKET, S3_ENDPOINT, S3_ACCESS_KEY, S3_SECRET_KEY } = process.env
if (!S3_BUCKET || !S3_ENDPOINT || !S3_ACCESS_KEY || !S3_SECRET_KEY) {
  throw new Error('Set S3_BUCKET, S3_ENDPOINT, S3_ACCESS_KEY and S3_SECRET_KEY')
}

const client = new S3Client({
  endpoint: S3_ENDPOINT,
  region: 'us-east-1',
  credentials: { accessKeyId: S3_ACCESS_KEY, secretAccessKey: S3_SECRET_KEY },
  forcePathStyle: true,
})

try {
  await client.send(new CreateBucketCommand({ Bucket: S3_BUCKET }))
} catch (err) {
  if (err.name !== 'BucketAlreadyOwnedByYou') throw err
}
