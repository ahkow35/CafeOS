import { handleAttachmentUpload } from '@/lib/uploads';

export const runtime = 'nodejs';

export async function POST(req: Request) {
  return handleAttachmentUpload('special-leave-doc', req);
}
