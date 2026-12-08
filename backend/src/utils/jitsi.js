import crypto from 'node:crypto';

/** Free Jitsi Meet room: https://meet.jit.si/Vidyora-<16 url-safe chars> (browser, screen share, chat). */
export const jitsiRoomUrl = () => `https://meet.jit.si/Vidyora-${crypto.randomBytes(12).toString('base64url')}`;
