import { request } from "./client";

export async function getStats(userId) {
  const result = await request("GET", `/stats/${userId}`);
  if (!result.success) throw new Error(result.error);
  return result.data;
}
