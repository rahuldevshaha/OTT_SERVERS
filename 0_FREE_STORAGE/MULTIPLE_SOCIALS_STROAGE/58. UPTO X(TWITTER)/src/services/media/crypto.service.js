import crypto from "node:crypto";
export const createJobKey = () => crypto.randomBytes(32);
export const encodeJobKey = (key) => Buffer.from(key).toString("base64");
