import { createClient } from '@supabase/supabase-js'
import dotenv from 'dotenv'

dotenv.config()

const supabaseUrl = process.env.SUPABASE_URL
const supabaseAnonKey = process.env.SUPABASE_ANON_KEY
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY

if (!supabaseUrl || !supabaseAnonKey || !supabaseServiceKey) {
  throw new Error('Missing Supabase environment variables configuration.')
}

const options = {
  auth: {
    autoRefreshToken: false,
    persistSession: false,
  },
}

// The one client for data. It bypasses row-level security, so routes and
// services must check who may see or change what. Never sign a user in on it:
// every later request would run as that user. Use createAuthClient() instead.
export const supabaseServiceRole = createClient(supabaseUrl, supabaseServiceKey, options)
export default supabaseServiceRole

// A fresh client for one sign-in, sign-up or token refresh
export const createAuthClient = () => createClient(supabaseUrl, supabaseAnonKey, options)
