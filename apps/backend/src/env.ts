import dotenv from 'dotenv';
dotenv.config();

export const NODE_ENV = process.env.NODE_ENV;
export const CLOUDFLARE_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
export const CLOUDFLARE_DATABASE_ID = process.env.CLOUDFLARE_DATABASE_ID;
export const CLOUDFLARE_D1_TOKEN = process.env.CLOUDFLARE_D1_TOKEN;
export const OPENAI_API_KEY = process.env.OPENAI_API_KEY!;
export const BW_API_KEY = process.env.BW_API_KEY!;
export const COINGECKO_API_KEY = process.env.COINGECKO_API_KEY!;
export const OXARCHIVE_API_KEY = process.env.OXARCHIVE_API_KEY!;
export const COINALYZE_API_KEY = process.env.COINALYZE_API_KEY!;