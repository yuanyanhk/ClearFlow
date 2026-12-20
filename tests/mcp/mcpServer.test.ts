import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { describe, it } from 'node:test';
import { AiImportService, BackupService, LedgerService } from '../../src/core/index.ts';
import type {
  AccountWithBalance,
  BackupRecord,
  Category,
  CreateBackupResult,
  PendingImportsResult,
  SummaryResult,
  Transaction,
  TransactionPage,
} from '../../src/core/index.ts';
import { SqliteUnitOfWork } from '../../src/infra/index.ts';
import { ClearFlowMcpAdapter } from '../../src/mcp/index.ts';
import { createApp } from '../../src/server/app.ts';
import { MockLlmVisionTransport } from '../fixtures/inMemoryUow.ts';

async function withTempDir(fn: (tempDir: string) => Promise<void>): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clearflow-mcp-test-'));
  try {
    await fn(tempDir);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

describe('ClearFlow MCP Server (Adapter, Stdio, and Streamable HTTP)', () => {
  it('supports querying resources, guarded mutations, idempotent retries, batch & AI imports, and backups via ClearFlowMcpAdapter', async () => {
    await withTempDir(async (tempDir) => {
      const dbPath = path.join(tempDir, 'mcp-adapter.db');
      const backupDir = path.join(tempDir, 'backups');
      const uow = new SqliteUnitOfWork(dbPath);
      const ledgerService = new LedgerService(uow);
      ledgerService.ensureDefaultCategories();

      const mockLlm = new MockLlmVisionTransport(() =>
        JSON.stringify({
          items: [
            {
              occurredAt: '2026-02-20T14:00:00',
              type: 'expense',
              amount: 42.5,
              currency: 'CNY',
              accountHint: 'MCP测试卡',
              parentCategory: '食品酒水',
              childCategory: '早午晚餐',
              merchant: 'AI导入咖啡',
              note: '美式',
              rawText: '2026-02-20,AI导入咖啡,42.50',
              confidence: 0.95,
            },
          ],
        }),
      );
      const aiImportService = new AiImportService(uow, mockLlm, { requireLlmConfig: false });
      const backupService = new BackupService(uow, { backupDir });
      const adapter = new ClearFlowMcpAdapter({
        uow,
        ledgerService,
        aiImportService,
        backupService,
      });

      try {
        assert.equal(adapter.listResources().length, 5);
        assert.equal(adapter.listTools().length, 19);

        // 1. Guardrail: mutation without userConfirmed: true fails with CONFIRMATION_REQUIRED
        const unconfirmed = await adapter.callTool('create_account', {
          idempotencyKey: 'idem-acc-unconfirmed-01',
          name: '未确认账户',
          kind: 'debit_card',
        });
        assert.equal(unconfirmed.ok, false);
        assert.equal(unconfirmed.error?.code, 'CONFIRMATION_REQUIRED');

        // 2. Create account + idempotent replay returns same account without duplicate error
        const accRes1 = await adapter.callTool<AccountWithBalance>('create_account', {
          idempotencyKey: 'idem-acc-create-0001',
          userConfirmed: true,
          name: 'MCP测试卡',
          kind: 'debit_card',
          currency: 'CNY',
          initialBalanceCents: 100000,
        });
        assert.equal(accRes1.ok, true);
        assert.ok(accRes1.data?.id);
        const accId = accRes1.data.id;

        const accReplay = await adapter.callTool<AccountWithBalance>('create_account', {
          idempotencyKey: 'idem-acc-create-0001',
          userConfirmed: true,
          name: 'MCP测试卡',
          kind: 'debit_card',
          currency: 'CNY',
          initialBalanceCents: 100000,
        });
        assert.equal(accReplay.ok, true);
        assert.equal(accReplay.data?.id, accId);

        // Reusing same idempotencyKey for a different tool -> CONFLICT
        const conflictKey = await adapter.callTool('create_category', {
          idempotencyKey: 'idem-acc-create-0001',
          userConfirmed: true,
          name: '冲突分类',
          type: 'expense',
        });
        assert.equal(conflictKey.ok, false);
        assert.equal(conflictKey.error?.code, 'CONFLICT');

        // 3. Create & update category
        const catRes = await adapter.callTool<Category>('create_category', {
          idempotencyKey: 'idem-cat-create-0001',
          userConfirmed: true,
          name: 'MCP自定义支出',
          type: 'expense',
        });
        assert.equal(catRes.ok, true);
        const catId = catRes.data!.id;

        const renamedCat = await adapter.callTool<Category>('update_category', {
          userConfirmed: true,
          categoryId: catId,
          name: 'MCP重命名分类',
        });
        assert.equal(renamedCat.ok, true);
        assert.equal(renamedCat.data?.name, 'MCP重命名分类');

        // 4. Create, update, query, and delete transaction
        const txCreate = await adapter.callTool<Transaction>('create_transaction', {
          idempotencyKey: 'idem-tx-create-0001',
          userConfirmed: true,
          type: 'expense',
          occurredAt: '2026-02-10T12:00:00',
          amountCents: 3500,
          currency: 'CNY',
          sourceAccountId: accId,
          categoryId: catId,
          merchant: '初始商户',
          note: '初始备注',
        });
        assert.equal(txCreate.ok, true);
        const txId = txCreate.data!.id;

        const txUpdate = await adapter.callTool<Transaction>('update_transaction', {
          userConfirmed: true,
          transactionId: txId,
          amountCents: 4500,
          merchant: '修改后商户',
        });
        assert.equal(txUpdate.ok, true);
        assert.equal(txUpdate.data?.amountCents, 4500);
        assert.equal(txUpdate.data?.merchant, '修改后商户');

        // Update account initial balance (balance adjustment)
        const accUpdated = await adapter.callTool<AccountWithBalance>('update_account', {
          userConfirmed: true,
          accountId: accId,
          initialBalanceCents: 200000,
        });
        assert.equal(accUpdated.ok, true);
        assert.equal(accUpdated.data?.balanceCents, 195500);

        // 5. Batch structured import (mode="posted" with externalHash dedup + mode="pending" -> confirm)
        const postedBatch = await adapter.callTool<{
          importedCount: number;
          skippedCount: number;
          transactions: Transaction[];
        }>('import_transactions_batch', {
          idempotencyKey: 'idem-batch-posted-01',
          userConfirmed: true,
          mode: 'posted',
          items: [
            {
              type: 'income',
              occurredAt: '2026-02-12T09:00:00',
              amountCents: 500000,
              currency: 'CNY',
              sourceAccountId: accId,
              merchant: '公司发薪',
              externalHash: 'ext-salary-202602',
            },
            {
              type: 'income',
              occurredAt: '2026-02-12T09:00:00',
              amountCents: 500000,
              currency: 'CNY',
              sourceAccountId: accId,
              merchant: '公司发薪重复',
              externalHash: 'ext-salary-202602',
            },
          ],
        });
        assert.equal(postedBatch.ok, true);
        assert.equal(postedBatch.data?.importedCount, 1);
        assert.equal(postedBatch.data?.skippedCount, 1);

        const pendingBatch = await adapter.callTool<{
          importedCount: number;
          items: Array<{ id: string }>;
        }>('import_transactions_batch', {
          idempotencyKey: 'idem-batch-pending-01',
          userConfirmed: true,
          mode: 'pending',
          sourceLabel: 'agent-staged-batch',
          items: [
            {
              type: 'expense',
              occurredAt: '2026-02-18T18:30:00',
              amountCents: 8800,
              sourceAccountId: accId,
              categoryId: catId,
              merchant: '待审核餐厅',
            },
          ],
        });
        assert.equal(pendingBatch.ok, true);
        const pendingItemId = pendingBatch.data!.items[0]!.id;

        // Modify pending item and confirm via MCP
        const editedPending = await adapter.callTool('update_pending_import', {
          userConfirmed: true,
          pendingItemId,
          amountCents: 9000,
          note: 'MCP修改过',
        });
        assert.equal(editedPending.ok, true);

        const confirmedPending = await adapter.callTool('confirm_pending_import', {
          idempotencyKey: 'idem-confirm-pend-01',
          userConfirmed: true,
          pendingItemId,
        });
        assert.equal(confirmedPending.ok, true);

        // 6. AI document import -> pending -> reject
        const aiDocRes = await adapter.callTool<{ items: Array<{ id: string }> }>(
          'import_document_with_ai',
          {
            idempotencyKey: 'idem-ai-doc-import-01',
            userConfirmed: true,
            fileName: 'mcp-bill.csv',
            content: '日期,商户,金额\n2026-02-20,AI导入咖啡,42.50',
            defaultAccountId: accId,
          },
        );
        assert.equal(aiDocRes.ok, true);
        const aiPendingId = aiDocRes.data!.items[0]!.id;

        const pendingResource = await adapter.readResource('clearflow://pending-imports');
        const pendingParsed = JSON.parse(pendingResource.text) as PendingImportsResult;
        assert.equal(pendingParsed.items.length, 1);

        const rejectedRes = await adapter.callTool('reject_pending_import', {
          userConfirmed: true,
          pendingItemId: aiPendingId,
        });
        assert.equal(rejectedRes.ok, true);

        // 7. Query summary, transactions with running balance, and clearflow://* resources
        const summaryRes = await adapter.callTool<SummaryResult>('get_ledger_summary', {
          accountId: accId,
        });
        assert.equal(summaryRes.ok, true);
        assert.equal(summaryRes.data?.totalsByCurrency.CNY?.incomeCents, 500000);
        assert.equal(summaryRes.data?.totalsByCurrency.CNY?.expenseCents, 4500 + 9000);

        const txListRes = await adapter.callTool<TransactionPage>('list_transactions', {
          accountId: accId,
        });
        assert.equal(txListRes.ok, true);
        assert.equal(txListRes.data?.totalCount, 3);
        assert.ok(txListRes.data?.balancesAfterByTxId?.[txId]);

        const summaryUri = await adapter.readResource(
          `clearflow://ledger/summary?accountId=${encodeURIComponent(accId)}`,
        );
        assert.equal(
          (JSON.parse(summaryUri.text) as SummaryResult).totalsByCurrency.CNY?.incomeCents,
          500000,
        );

        // 8. Delete transaction & create snapshot backup via MCP
        const delTx = await adapter.callTool('delete_transaction', {
          userConfirmed: true,
          transactionId: txId,
        });
        assert.equal(delTx.ok, true);

        const snapRes = await adapter.callTool<CreateBackupResult>('create_backup_snapshot', {
          userConfirmed: true,
          uploadToGoogleDrive: false,
        });
        assert.equal(snapRes.ok, true);
        assert.ok(fs.existsSync(snapRes.data!.backup.localPath));

        const backupsList = await adapter.callTool<BackupRecord[]>('list_backups', {});
        assert.equal(backupsList.ok, true);
        assert.equal(backupsList.data?.length, 1);
      } finally {
        uow.close();
      }
    });
  });

  it('runs a real Stdio MCP server subprocess (src/mcp/main.ts) over JSON-RPC 2.0', async () => {
    await withTempDir(async (tempDir) => {
      const dbPath = path.join(tempDir, 'stdio-mcp.db');
      const mcpMainPath = path.resolve('src/mcp/main.ts');

      const child = spawn(process.execPath, [mcpMainPath], {
        env: {
          ...process.env,
          CLEARFLOW_DB_PATH: dbPath,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const rl = readline.createInterface({ input: child.stdout });
      const pendingReplies: Array<(line: string) => void> = [];
      const bufferedLines: string[] = [];

      rl.on('line', (line) => {
        const waiter = pendingReplies.shift();
        if (waiter) {
          waiter(line);
        } else {
          bufferedLines.push(line);
        }
      });

      const nextReply = (): Promise<Record<string, unknown>> =>
        new Promise((resolve, reject) => {
          if (bufferedLines.length > 0) {
            resolve(JSON.parse(bufferedLines.shift()!));
            return;
          }
          const timer = setTimeout(() => reject(new Error('Timed out waiting for stdio MCP reply')), 8000);
          pendingReplies.push((line) => {
            clearTimeout(timer);
            resolve(JSON.parse(line));
          });
        });

      const send = (msg: unknown) => {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      };

      try {
        // 1. initialize
        send({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test-agent', version: '1.0' },
          },
        });
        const initRes = await nextReply();
        assert.equal(initRes.id, 1);
        const initResult = initRes.result as {
          protocolVersion: string;
          serverInfo: { name: string };
        };
        assert.equal(initResult.protocolVersion, '2025-03-26');
        assert.equal(initResult.serverInfo.name, 'clearflow-mcp');

        // Notification produces no reply
        send({ jsonrpc: '2.0', method: 'notifications/initialized' });

        // 2. tools/list & resources/list
        send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        const toolsRes = await nextReply();
        const tools = (toolsRes.result as { tools: Array<{ name: string }> }).tools;
        assert.ok(tools.some((t) => t.name === 'create_transaction'));
        assert.ok(tools.some((t) => t.name === 'import_transactions_batch'));

        send({ jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} });
        const resList = await nextReply();
        const resources = (resList.result as { resources: Array<{ uri: string }> }).resources;
        assert.equal(resources.length, 5);

        // 3. Create account via stdio tools/call, then read clearflow://accounts
        send({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'create_account',
            arguments: {
              idempotencyKey: 'stdio-acc-0001',
              userConfirmed: true,
              name: 'Stdio钱包',
              kind: 'ewallet',
              currency: 'CNY',
              initialBalanceCents: 50000,
            },
          },
        });
        const createAccRes = await nextReply();
        const toolCallResult = createAccRes.result as {
          isError: boolean;
          content: Array<{ text: string }>;
        };
        assert.equal(toolCallResult.isError, false);
        const createdAcc = JSON.parse(toolCallResult.content[0]!.text) as AccountWithBalance;
        assert.equal(createdAcc.name, 'Stdio钱包');

        send({
          jsonrpc: '2.0',
          id: 5,
          method: 'resources/read',
          params: { uri: 'clearflow://accounts' },
        });
        const accReadRes = await nextReply();
        const contents = (accReadRes.result as { contents: Array<{ text: string }> }).contents;
        const accounts = JSON.parse(contents[0]!.text) as AccountWithBalance[];
        assert.equal(accounts.length, 1);
        assert.equal(accounts[0]?.balanceCents, 50000);
      } finally {
        rl.close();
        child.stdin.end();
        await new Promise<void>((resolve) => {
          child.once('exit', () => resolve());
          setTimeout(() => {
            child.kill();
            resolve();
          }, 2000);
        });
      }
    });
  });

  it('exposes Streamable HTTP MCP endpoint (/mcp) with optional Bearer token auth', async () => {
    await withTempDir(async (tempDir) => {
      const dbPath = path.join(tempDir, 'http-mcp.db');
      const app = createApp({
        dbPath,
        port: 0,
        llmTransport: new MockLlmVisionTransport(),
        mcpToken: 'secret-mcp-token-123',
      });
      const { baseUrl } = await app.start();

      try {
        // Missing token -> 401
        const unauthRes = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        });
        assert.equal(unauthRes.status, 401);

        const authHeaders = {
          'Content-Type': 'application/json',
          Authorization: 'Bearer secret-mcp-token-123',
        };

        // GET /mcp metadata
        const metaRes = await fetch(`${baseUrl}/mcp`, { headers: authHeaders });
        assert.equal(metaRes.status, 200);
        const meta = (await metaRes.json()) as { name: string; toolsCount: number };
        assert.equal(meta.name, 'clearflow-mcp');
        assert.equal(meta.toolsCount, 19);

        // Notification -> 202 Accepted
        const notifRes = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        });
        assert.equal(notifRes.status, 202);

        // Create account + query summary via POST /mcp
        const callRes = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 10,
            method: 'tools/call',
            params: {
              name: 'create_account',
              arguments: {
                idempotencyKey: 'http-mcp-acc-0001',
                userConfirmed: true,
                name: 'HTTP测试卡',
                kind: 'debit_card',
                currency: 'CNY',
                initialBalanceCents: 88000,
              },
            },
          }),
        });
        assert.equal(callRes.status, 200);
        const callJson = (await callRes.json()) as {
          result: { isError: boolean; content: Array<{ text: string }> };
        };
        assert.equal(callJson.result.isError, false);
        assert.equal((JSON.parse(callJson.result.content[0]!.text) as AccountWithBalance).name, 'HTTP测试卡');
      } finally {
        await app.close();
      }
    });
  });
});
