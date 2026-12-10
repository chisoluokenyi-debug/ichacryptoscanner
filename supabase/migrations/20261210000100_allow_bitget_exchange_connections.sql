ALTER TABLE public.exchange_connections DROP CONSTRAINT IF EXISTS exchange_connections_exchange_id_check;
ALTER TABLE public.exchange_connections ADD CONSTRAINT exchange_connections_exchange_id_check CHECK (exchange_id = ANY (ARRAY['binance'::text, 'bybit'::text, 'bybit_testnet'::text, 'okx'::text, 'mexc'::text, 'bitget'::text]));
