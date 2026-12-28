const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Runs a Supabase call up to three times, for brief database or network errors.
 * Exceptions raised by our own SQL functions (P0001) are not retried.
 * Only for calls that are safe, or almost always safe, to repeat.
 */
export async function withRetry(call) {
  for (let attempt = 1; ; attempt++) {
    const { data, error } = await call()
    if (!error) return data
    if (attempt === 3 || error.code === 'P0001') throw error
    await wait(200 * attempt)
  }
}
