# Sistema UMA-UEMS

Sistema web de matrícula, documentos e controle de presença por QR Code da UMA.

## Produção

- Aplicação: Vercel
- Dados: Supabase PostgreSQL
- Arquivos privados: Supabase Storage
- Publicação: automática a partir do GitHub

## Variáveis da Vercel

Configure em **Project Settings → Environment Variables**:

- `SUPABASE_URL`
- `SUPABASE_SECRET_KEY`
- `SESSION_SECRET`

Nunca grave valores reais dessas variáveis no repositório.

## Desenvolvimento local

```bash
pnpm install
pnpm start
```

Sem as variáveis do Supabase, o sistema usa `storage-local/db.json` apenas para desenvolvimento local.

## Migrações

As alterações estruturais ficam em `supabase/migrations`. O script `scripts/migrate-and-import.js`
serve exclusivamente para a primeira importação do banco local e interrompe a execução caso já existam
dados no Supabase.
