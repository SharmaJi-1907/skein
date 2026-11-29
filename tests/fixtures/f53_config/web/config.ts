export const api = process.env.NEXT_PUBLIC_API;
export function token() {
  return process.env["API_TOKEN"];
}
// process.env.COMMENTED_OUT is in a comment: not a read
