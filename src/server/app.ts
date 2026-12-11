import { presentationSchema, presentationText } from '../shared/presentation.ts';
import {
  answerChoicesSchema,
  questionAnswerSchema,
  writtenAnswer,
  type AnswerChoice,
} from '../shared/answer-choices.ts';
import { approvalContent, approvalTitle } from './action-presentation.ts';
import Fastify, { type FastifyReply } from 'fastify';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { SpeechService } from './speech.ts';
import {
  browserBackend,
  readBrowserBackend,
  resolveBrowserView,
  writeBrowserBackend,
} from './browser-backend.ts';
import { probeKasmvncBrowser, resolveBrowserBackend } from '../providers/kasmvnc-browser/index.ts';
import { createManualBrowsers } from './manual-browser.ts';
import type { ChromeAttach } from '../providers/agent-browser/network.ts';
import { messageInput, registerAudioMessages } from './audio-messages.ts';
import { messageTooLongError } from '../shared/message-limits.ts';
import type { ServerResponse } from 'node:http';
import { z } from 'zod';
import { pool } from './db.ts';
import { recordInstinctBrowserUse } from './instinct-browser-use.ts';
import {
  accessOrigin,
  authToken,
  configuration,
  dataRoot,
  desktopAccess,
  ownerId,
  port,
} from './config.ts';
import { events, type ServerEvent } from './events.ts';
import { artifactView, localArtifacts, type ArtifactService } from './artifacts.ts';
import {
  activeHandoffSql,
  activeThread,
  chatRecovery,
  ownerStarted,
  pendingAnswerChoicesSql,
  reactToAssistantMessage,
  resetThread,
  restartChatContext,
  clearChatContext,
  resumeAfterHandoff,
  stopSignal,
  messageIntakeSignal,
  stopThread,
  submitUserMessage,
} from './thread.ts';
import { deleteSession, listSessions, renameSession, switchSession } from './sessions.ts';
import { reactionReplySql } from './turn-chain.ts';
import { isMessageReaction } from '../shared/emoji.ts';
import { accessKey, registerLocalAccess } from './access.ts';
import { logFailure, withFailureLog, type FailureLogSink } from './failure-log.ts';
import { fileBytes } from '../shared/files.ts';
import { BrowserActionError, type BrowserAction, type Computer } from '../ports/computer.ts';
import type { ControlRequest } from './instinct-link/control.ts';
import { browserErrorMessage } from '../shared/browser-errors.ts';
import { browserHandoffInputs, manualBrowser } from '../shared/browser-handoff.ts';
import type {
  Activity,
  ApprovalState,
  Configuration,
  Message,
  MessageHistoryPage,
  MessageReaction,
  Turn,
} from '../shared/contracts.ts';
import type { createChatVerification } from './chat-verification.ts';
import { registerWorkAdmission, type WorkAdmission } from './work-admission.ts';
import { registerAnalyticsRoutes, snapshotAnalytics, type CaptureAnalytics } from './analytics.ts';
import { messagePreview } from './message-preview.ts';
import { validateRequestText } from './request-text.ts';

const messageFields = `m.id,m.role,m.text,CASE WHEN m.role='user' THEN m.display_text END AS "displayText",m.audio_caption AS "audioCaption",m.turn_id AS "turnId",m.created_at AS "createdAt",m.attachments,m.stream_id AS "streamId",m.reaction,m.assistant_reaction AS "assistantReaction",m.reply_to_message_id AS "replyToMessageId",m.suggestions,m.presentation,m.answer_choices AS "answerChoices",(${pendingAnswerChoicesSql}) AS "answerChoicesPending",
 (m.role='user' AND (m.approval_answer IS NOT NULL OR (m.question_answer IS NOT NULL AND m.text<>'' AND jsonb_array_length(m.attachments)=0))) AS "cardAnswer",
 CASE WHEN m.role='assistant' AND m.answer_choices IS NOT NULL THEN (SELECT json_build_object('answer',a.question_answer,'text',a.text) FROM messages a
   WHERE a.reply_to_message_id=m.id AND a.owner_id=m.owner_id AND a.role='user' AND a.question_answer IS NOT NULL AND a.text<>'' AND jsonb_array_length(a.attachments)=0 ORDER BY a.created_at,a.id LIMIT 1) END AS "choiceAnswer",
 CASE WHEN m.role='assistant' THEN (SELECT json_build_object('id',a.id,'status',a.status,'action',a.action,'title',a.title,'decline',a.decline,'cardQuestion',a.card_question,'args',a.args,'failure',CASE WHEN a.status IN ('expired','uncertain') AND jsonb_typeof(a.result->'error')='string' THEN a.result->>'error' END,'active',u.status IN ('running','waiting'),'executionActive',e.status IN ('queued','running','waiting')) FROM approvals a
   JOIN turns u ON u.id=a.turn_id AND u.owner_id=a.owner_id LEFT JOIN turns e ON e.id=a.execution_turn_id AND e.owner_id=a.owner_id
   WHERE a.confirmation_message_id=m.id AND a.owner_id=m.owner_id LIMIT 1) END AS "approval",
 CASE WHEN m.role='assistant' AND (m.answer_choices IS NOT NULL OR EXISTS (SELECT 1 FROM approvals a WHERE a.confirmation_message_id=m.id AND a.owner_id=m.owner_id))
   THEN (SELECT COALESCE(
     (SELECT json_build_object('kind','task','id',k.id,'title',k.title) FROM tasks k WHERE k.owner_id=m.owner_id AND k.session_id=w.session_id ORDER BY k.created_at DESC LIMIT 1),
     (SELECT json_build_object('kind','schedule','id',r.id,'title',r.title) FROM schedule_runs r WHERE r.owner_id=m.owner_id AND r.turn_id=w.session_id LIMIT 1))
     FROM turns w WHERE w.id=m.turn_id AND w.owner_id=m.owner_id)
   WHEN m.role='user' THEN (SELECT json_build_object('kind','task','id',k.id,'title',k.title,'turnId',d.id) FROM turns d
     JOIN tasks k ON k.id=d.task_id AND k.owner_id=d.owner_id
     WHERE d.owner_id=m.owner_id AND d.message_id=m.id AND d.task_id IS NOT NULL AND d.task_revision>1
     ORDER BY d.created_at DESC,d.id DESC LIMIT 1) END AS "work",
 CASE WHEN target.id IS NULL OR ${reactionReplySql('target')} THEN NULL ELSE COALESCE(
   CASE WHEN m.role='assistant' AND target.role='assistant' THEN (SELECT json_build_object('id',o.id,'role','user','text','','isQuote',false)
     FROM tasks k JOIN messages o ON o.owner_id=k.owner_id AND o.role='user' AND o.hidden_at IS NULL AND o.id=COALESCE(
       (SELECT d.message_id FROM turns d WHERE d.owner_id=k.owner_id AND d.task_id=k.id AND d.task_revision>1
         AND d.message_id IS NOT NULL AND COALESCE(d.started_at,d.finished_at)<=m.created_at
         AND NOT starts_with(COALESCE(d.source_id,''),'reaction-reply:')
         ORDER BY COALESCE(d.started_at,d.finished_at) DESC,d.id DESC LIMIT 1),
       k.source_message_id)
     WHERE k.owner_id=m.owner_id AND k.message_id=target.id LIMIT 1) END,
   json_build_object('id',target.id,'role',target.role,'text',COALESCE(m.reply_quote,''),'isQuote',m.reply_quote IS NOT NULL)) END AS "replyTo"`;
const chatMessageSql = `NOT ${reactionReplySql('m')}`;
const textMessageOptions = {
  bodyLimit: 8 * 1024 * 1024,
  config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
};
function visualText(presentation: unknown) {
  const visual = presentationSchema.safeParse(presentation);
  return visual.success ? presentationText(visual.data) : '';
}

type ApprovalRow = {
  id: string;
  status: string;
  action: string;
  args: unknown;
  title?: string | null;
  decline?: string | null;
  cardQuestion?: string | null;
  active: boolean;
  executionActive: boolean | null;
  failure?: string | null;
};
type ChoiceAnswerRow = { answer: unknown; text: string };

function approvalState(row: ApprovalRow): ApprovalState {
  if (row.status === 'pending') return row.active ? 'pending' : 'expired';
  if (row.status === 'confirmed') return row.executionActive ? 'working' : 'expired';
  if (row.status === 'executing') return row.executionActive ? 'working' : 'uncertain';
  if (row.status === 'completed') return 'done';
  if (row.status === 'declined' || row.status === 'uncertain') return row.status;
  return 'expired';
}

function choiceAnswerView(options: AnswerChoice[], row: ChoiceAnswerRow | null | undefined) {
  const answer = questionAnswerSchema.safeParse(row?.answer);
  if (!row || !answer.success) return undefined;
  if (!('choiceIds' in answer.data)) return { choiceIds: [], text: row.text };
  const { choiceIds, custom } = answer.data;
  const text =
    custom &&
    writtenAnswer(
      options.filter((option) => choiceIds.includes(option.id)),
      row.text,
    );
  return { choiceIds, ...(text ? { text } : {}) };
}

type MessageRow = Omit<Message, 'approval' | 'choiceAnswer' | 'cardAnswer' | 'work'> & {
  work?: Message['work'] | null;
  assistantReaction?: MessageReaction | null;
  approval?: ApprovalRow | null;
  choiceAnswer?: ChoiceAnswerRow | null;
  cardAnswer?: boolean | null;
};

function messageView(row: MessageRow): Message {
  const {
    assistantReaction,
    presentation,
    displayText,
    audioCaption,
    answerChoices,
    answerChoicesPending,
    approval,
    choiceAnswer,
    cardAnswer,
    work,
    ...message
  } = row;
  const visual =
    message.role === 'assistant' ? presentationSchema.safeParse(presentation) : undefined;
  const choices =
    message.role === 'assistant' ? answerChoicesSchema.safeParse(answerChoices) : undefined;
  const answered = choices?.success
    ? choiceAnswerView(choices.data.options, choiceAnswer)
    : undefined;
  return {
    ...message,
    ...(message.role === 'user' && typeof displayText === 'string' ? { displayText } : {}),
    ...(typeof audioCaption === 'string' ? { audioCaption } : {}),
    ...(visual?.success ? { presentation: visual.data } : {}),
    ...(choices?.success
      ? { answerChoices: choices.data, answerChoicesPending: answerChoicesPending === true }
      : {}),
    ...(answered ? { choiceAnswer: answered } : {}),
    ...(approval
      ? {
          approval: {
            id: approval.id,
            state: approvalState(approval),
            ...(approval.failure ? { failure: approval.failure } : {}),
            ...approvalTitle(approval.action),
            ...(approval.title ? { title: approval.title } : {}),
            ...(approval.decline ? { decline: approval.decline } : {}),
            ...approvalContent(approval.action, approval.args),
            ...(approval.cardQuestion ? { cardQuestion: approval.cardQuestion } : {}),
          },
        }
      : {}),
    ...(cardAnswer ? { cardAnswer: true as const } : {}),
    ...(work ? { work } : {}),
    reactions: [
      ...(message.reaction ? [{ actor: 'user' as const, reaction: message.reaction }] : []),
      ...(assistantReaction ? [{ actor: 'assistant' as const, reaction: assistantReaction }] : []),
    ],
  };
}

export interface AppDependencies {
  failureLog?: FailureLogSink;
  analytics?: CaptureAnalytics;
  admission?: WorkAdmission;
  artifacts?: ArtifactService;
  speech?: SpeechService;
  attributeAudioUsage?: (client: PoolClient, ids: string[], turnId: string) => Promise<void>;
  submitMessage?: typeof submitUserMessage;
  reactToMessage?: (
    messageId: string,
    reaction: MessageReaction | null,
    wake: boolean,
    replyChannel: string,
  ) => ReturnType<typeof reactToAssistantMessage>;
  verification?: Awaited<ReturnType<typeof createChatVerification>>;
  computer?: Pick<
    Computer,
    'act' | 'screenshot' | 'control' | 'view' | 'screenStatus' | 'clear' | 'discard'
  >;
  configuration?: () => Configuration;
  onboard?: (timeZone?: string, threadId?: string) => Promise<unknown>;
  taskLedger?: () => Promise<import('../shared/contracts.ts').Task[]>;
  activity?: () => Promise<Activity[]>;
  planningTasks?: () => string | undefined;
  rateLimit?: boolean;
  /* The Instinct control channel asks Lume for a settings or model change through Lume's own
     API, so every verb keeps the same validation, audit and guards as the screen it mirrors. */
  controlTransport?: { inject?: ControlRequest };
  /* The owner's own Chrome, reached through Chrome's own remote debugging endpoint. Nothing
     secret crosses this boundary: the endpoint is loopback, and Chrome asks the owner to allow
     the connection itself. */
  chromeAttach?: ChromeAttach;
}

export async function createApp(dependencies: AppDependencies = {}) {
  const publicConfiguration = dependencies.configuration ?? configuration;
  const artifacts = dependencies.artifacts ?? localArtifacts;
  async function messageViews(rows: MessageRow[]) {
    const replyIds = [
      ...new Set(
        rows.flatMap((row) => (row.replyTo && !row.replyTo.isQuote ? [row.replyTo.id] : [])),
      ),
    ];
    const targets = replyIds.length
      ? await pool.query<{ id: string; role: string; text: string; presentation: unknown }>(
          "SELECT id,role,COALESCE(CASE WHEN role='user' THEN display_text END,audio_caption,text) AS text,presentation FROM messages WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND hidden_at IS NULL",
          [ownerId, replyIds],
        )
      : { rows: [] };
    const previews = new Map(
      targets.rows.map((target) => [
        target.id,
        messagePreview(
          target.text.trim() || target.role !== 'assistant'
            ? target.text
            : visualText(target.presentation),
        ),
      ]),
    );
    return rows.map((message) =>
      messageView(
        message.replyTo && !message.replyTo.isQuote
          ? {
              ...message,
              replyTo: { ...message.replyTo, text: previews.get(message.replyTo.id) ?? '' },
            }
          : message,
      ),
    );
  }
  const app = Fastify({
    logger: false,
    bodyLimit: 256 * 1024,
    requestTimeout: 300_000,
    trustProxy: false,
    forceCloseConnections: true,
  });
  const streams = new Set<ServerResponse>();
  /* Threads whose browser the owner opened from the panel, and when. The session outlives the
     panel: nothing here closes a browser. */
  const manualBrowsers = createManualBrowsers();
  const browserFrameAcks = new Map<
    string,
    { turnId: string; browserId: string; acknowledge(): void }
  >();
  if (dependencies.failureLog)
    app.addHook('onRequest', (_request, _reply, done) =>
      withFailureLog(dependencies.failureLog!, done),
    );
  if (dependencies.analytics) registerAnalyticsRoutes(app, dependencies.analytics);
  app.addHook('preClose', async () => {
    for (const stream of streams) stream.end();
  });
  registerLocalAccess(
    app,
    port,
    desktopAccess
      ? { key: desktopAccess.token, desktop: true }
      : {
          key: authToken ?? (await accessKey(dataRoot)),
          origin: accessOrigin,
          bearer: authToken !== undefined,
        },
  );
  if (dependencies.controlTransport) {
    const headers = {
      host: `127.0.0.1:${port}`,
      ...(desktopAccess
        ? { 'x-nod-desktop-token': desktopAccess.token }
        : authToken
          ? { authorization: `Bearer ${authToken}` }
          : {}),
    };
    dependencies.controlTransport.inject = async (method, url, body) => {
      const response = await app.inject({
        method,
        url,
        headers,
        ...(body === undefined ? {} : { payload: body as Record<string, unknown> }),
      });
      let parsed: unknown;
      try {
        parsed = response.json();
      } catch {
        parsed = response.body;
      }
      return {
        status: response.statusCode,
        body: parsed,
        ...(response.rawPayload?.length ? { bytes: response.rawPayload } : {}),
      };
    };
  }
  app.addHook('preValidation', async (request) => {
    validateRequestText([request.body, request.query, request.params]);
  });
  if (desktopAccess && dependencies.admission) registerWorkAdmission(app, dependencies.admission);
  app.setErrorHandler((error, request, reply) => {
    const known =
      error instanceof Error
        ? (error as Error & { statusCode?: number; retryable?: boolean; code?: string })
        : undefined;
    const status = error instanceof z.ZodError ? 400 : known?.statusCode || 500;
    const messageTooLong =
      (request.routeOptions.url === '/api/messages' ||
        request.routeOptions.url === '/api/messages/audio') &&
      (known?.code === 'message_too_long' ||
        (error instanceof z.ZodError &&
          error.issues.some(
            (issue) =>
              issue.code === 'too_big' && issue.path.length === 1 && issue.path[0] === 'text',
          )));
    if (status >= 500)
      logFailure('request_failed', error, {
        method: request.method,
        operation: request.routeOptions.url?.split('/').filter(Boolean).join(' '),
        status,
      });
    reply.code(status).send({
      ...(known?.retryable === true ? { retryable: true } : {}),
      ...(status === 409 && known?.code === 'question_unavailable'
        ? { code: 'question_unavailable' }
        : {}),
      ...(messageTooLong ? { code: 'message_too_long' } : {}),
      error: messageTooLong
        ? messageTooLongError
        : error instanceof z.ZodError
          ? 'Check the supplied values.'
          : status < 500
            ? known?.message
            : 'This request could not be completed. Check the local service and try again.',
    });
  });
  await app.register(rateLimit, {
    global: false,
    keyGenerator: () => ownerId,
    allowList: () => dependencies.rateLimit === false,
  });
  await app.register(multipart, { limits: { fileSize: fileBytes, files: 1, fields: 5 } });
  const audioMessages = registerAudioMessages(app, dependencies);
  app.get('/api/health', async () => {
    await pool.query('SELECT 1');
    return { ok: true };
  });
  if (desktopAccess)
    app.get('/api/desktop/status', async () => {
      const result = await pool.query<{ source: string; visible: boolean; task: boolean }>(
        `SELECT u.source,${ownerStarted()} AS visible,to_jsonb(u)->>'task_id' IS NOT NULL AS task
         FROM turns u WHERE u.owner_id=$1 AND u.status='running'`,
        [ownerId],
      );
      return { running: result.rows };
    });
  const turnFields = `u.id,u.status,u.source,u.error,u.created_at AS "createdAt",u.finished_at AS "finishedAt",
    CASE WHEN ${activeHandoffSql}
      THEN (SELECT m.id FROM messages m WHERE m.turn_id=u.id AND m.owner_id=u.owner_id AND m.role='assistant' ORDER BY m.created_at DESC,m.id DESC LIMIT 1) END AS "handoffMessageId"`;
  async function messageTurns(threadId: string, ids: string[]): Promise<Turn[]> {
    if (!ids.length) return [];
    const result = await pool.query(
      `SELECT ${turnFields} FROM turns u WHERE u.owner_id=$1 AND u.thread_id=$2 AND u.id=ANY($3::uuid[])`,
      [ownerId, threadId, [...new Set(ids)]],
    );
    return result.rows;
  }
  app.get('/api/configuration', async () => publicConfiguration());
  app.get('/api/state', async () => {
    const thread = await activeThread(pool);
    const cleared = (
      await pool.query<{ at: string | null }>(
        `SELECT to_char(chat_cleared_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at FROM threads WHERE id=$1 AND owner_id=$2`,
        [thread.id, ownerId],
      )
    ).rows[0]?.at;
    const messageRows = pool.query(
      `SELECT ${messageFields} FROM (SELECT m.* FROM messages m WHERE m.owner_id=$1 AND m.thread_id=$2 AND m.hidden_at IS NULL AND m.created_at>=COALESCE($3::timestamptz,'-infinity') AND ${chatMessageSql} ORDER BY date_trunc('milliseconds',m.created_at) DESC,m.id DESC LIMIT 151) m
         LEFT JOIN messages target ON target.id=m.reply_to_message_id AND target.owner_id=m.owner_id AND target.hidden_at IS NULL ORDER BY date_trunc('milliseconds',m.created_at),m.id`,
      [ownerId, thread.id, cleared ?? null],
    );
    const hiddenMetadata = messageRows.then(({ rows }) =>
      pool.query<{ count: number; ids: string[]; visibleIds: string[] }>(
        `SELECT
          (SELECT count(*)::int FROM messages WHERE owner_id=$1 AND thread_id=$2 AND hidden_at IS NOT NULL) AS count,
          ARRAY(SELECT id FROM messages WHERE owner_id=$1 AND thread_id=$2 AND hidden_at IS NOT NULL
            ORDER BY hidden_at DESC,id DESC LIMIT 150) AS ids,
          ARRAY(SELECT id FROM messages WHERE owner_id=$1 AND thread_id=$2
            AND id=ANY($3::uuid[]) AND hidden_at IS NULL) AS "visibleIds"`,
        [ownerId, thread.id, rows.map((message) => message.id)],
      ),
    );
    const [
      messages,
      hiddenMessages,
      turns,
      pendingChoices,
      verificationRequests,
      activity,
      recovery,
    ] = await Promise.all([
      messageRows,
      hiddenMetadata,
      pool.query(
        `SELECT ${turnFields} FROM turns u WHERE u.owner_id=$1 AND u.thread_id=$2 ORDER BY u.created_at DESC LIMIT 50`,
        [ownerId, thread.id],
      ),
      pool.query<{ id: string }>(
        `SELECT m.id FROM turns waiting JOIN LATERAL (
          SELECT m.* FROM messages m WHERE m.turn_id=waiting.id AND m.owner_id=waiting.owner_id
            AND m.thread_id=waiting.thread_id AND m.role='assistant' AND m.hidden_at IS NULL
          ORDER BY m.created_at DESC,m.id DESC LIMIT 1
        ) m ON true
        WHERE waiting.owner_id=$1 AND waiting.thread_id=$2 AND waiting.status='waiting'
          AND waiting.waiting_reason='question' AND ${pendingAnswerChoicesSql}`,
        [ownerId, thread.id],
      ),
      dependencies.verification?.pending() ?? [],
      dependencies.activity?.() ?? [],
      chatRecovery(thread.id),
    ]);
    const hasEarlierMessages = messages.rows.length > 150;
    const visibleIds = new Set(hiddenMessages.rows[0]!.visibleIds);
    const visibleMessages = messages.rows
      .slice(hasEarlierMessages ? 1 : 0)
      .filter((message) => visibleIds.has(message.id));
    const recentIds = new Set(turns.rows.map((turn) => turn.id));
    const olderTurns = await messageTurns(
      thread.id,
      visibleMessages.map((message) => message.turnId).filter((id) => id && !recentIds.has(id)),
    );
    const planning = dependencies.planningTasks?.();
    return {
      threadId: thread.id,
      ...(cleared ? { chatClearedAt: cleared } : {}),
      ...(recovery ? { chatRecovery: recovery } : {}),
      tasks: await dependencies.taskLedger?.(),
      hasEarlierMessages,
      hiddenMessageCount: hiddenMessages.rows[0]!.count,
      hiddenMessageIds: hiddenMessages.rows[0]!.ids,
      pendingAnswerChoiceMessageIds: pendingChoices.rows.map(({ id }) => id),
      messages: await messageViews(visibleMessages),
      turns: [...turns.rows, ...olderTurns],
      activity,
      verificationRequests,
      planningTasks: planning !== undefined,
      ...(planning ? { planningStep: planning } : {}),
      configuration: publicConfiguration(),
    };
  });
  app.get('/api/messages/search', async (request) => {
    const { q } = z.object({ q: z.string().trim().min(1).max(200) }).parse(request.query);
    const thread = await activeThread(pool);
    const { rows } = await pool.query(
      `SELECT ${messageFields},ts_headline('english',m.text,websearch_to_tsquery('english',$3),'StartSel="", StopSel="", MaxWords=35, MinWords=15, ShortWord=0') AS snippet
       FROM messages m LEFT JOIN messages target ON target.id=m.reply_to_message_id AND target.owner_id=m.owner_id AND target.hidden_at IS NULL
       LEFT JOIN LATERAL (
         SELECT jsonb_path_query_array(m.presentation,'strict $.** ? (@.type() == "object").keyvalue() ? (@.key != "version" && @.key != "type" && @.key != "id" && @.key != "artifactId" && @.key != "sectionId" && @.key != "from" && @.key != "to" && @.key != "chart").value ? (@.type() == "string" || @.type() == "number")')
           || jsonb_path_query_array(m.presentation,'strict $.** ? (@.type() == "array")[*] ? (@.type() == "string" || @.type() == "number")') AS content
         WHERE m.role='assistant' AND m.presentation->>'version'='1'
       ) visual ON true
       WHERE m.owner_id=$1 AND m.thread_id=$2 AND m.hidden_at IS NULL AND ${chatMessageSql} AND (
         to_tsvector('english',m.text) @@ websearch_to_tsquery('english',$3) OR strpos(lower(m.text),lower($3))>0
         OR jsonb_to_tsvector('english',visual.content,'["string","numeric"]') @@ websearch_to_tsquery('english',$3)
         OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(visual.content) value WHERE strpos(lower(value),lower($3))>0)
       ) ORDER BY m.created_at DESC,m.id DESC LIMIT 50`,
      [ownerId, thread.id, q],
    );
    const visualTexts = rows.flatMap((row) => {
      const fallback = row.role === 'assistant' ? visualText(row.presentation) : '';
      if (!fallback) return [];
      return [{ id: row.id, text: [row.text, fallback].filter(Boolean).join('\n\n') }];
    });
    const visualSnippets = new Map(
      (visualTexts.length
        ? (
            await pool.query<{ id: string; snippet: string }>(
              `SELECT id,ts_headline('english',text,websearch_to_tsquery('english',$2),'StartSel="", StopSel="", MaxWords=35, MinWords=15, ShortWord=0') AS snippet
             FROM jsonb_to_recordset($1::jsonb) AS content(id text,text text)`,
              [JSON.stringify(visualTexts), q],
            )
          ).rows
        : []
      ).map((row) => [row.id, row.snippet]),
    );
    const messages = await messageViews(rows);
    return messages.map((message, index) => ({
      ...message,
      snippet: visualSnippets.get(message.id) ?? (rows[index].snippet as string),
    }));
  });
  app.get('/api/messages/around/:id', async (request) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const thread = await activeThread(pool);
    const hit = (
      await pool.query(
        `SELECT m.created_at FROM messages m WHERE m.id=$1 AND m.owner_id=$2 AND m.thread_id=$3 AND m.hidden_at IS NULL AND ${chatMessageSql}`,
        [id, ownerId, thread.id],
      )
    ).rows[0];
    if (!hit) throw Object.assign(new Error('Message not found.'), { statusCode: 404 });
    const { rows } = await pool.query(
      `SELECT ${messageFields} FROM messages m LEFT JOIN messages target ON target.id=m.reply_to_message_id AND target.owner_id=m.owner_id AND target.hidden_at IS NULL WHERE m.owner_id=$1 AND m.thread_id=$2 AND m.hidden_at IS NULL AND ${chatMessageSql} AND m.created_at BETWEEN $3::timestamptz-interval '1 day' AND $3::timestamptz+interval '1 day' ORDER BY (m.id=$4) DESC,abs(extract(epoch FROM m.created_at-$3::timestamptz)),m.id LIMIT 60`,
      [ownerId, thread.id, hit.created_at, id],
    );
    return messageViews(rows);
  });
  app.get('/api/messages', async (request) => {
    const query = z
      .object({
        before: z.iso.datetime({ offset: true }).optional(),
        beforeId: z.uuid().optional(),
        threadId: z.uuid().optional(),
      })
      .parse(request.query);
    const thread = await activeThread(pool);
    if (query.threadId !== undefined && query.threadId !== thread.id)
      throw Object.assign(
        new Error('This conversation has been reset. Reload it before continuing.'),
        { statusCode: 409 },
      );
    const rows = await pool.query(
      `SELECT ${messageFields} FROM messages m
      LEFT JOIN messages target ON target.id=m.reply_to_message_id AND target.owner_id=m.owner_id AND target.hidden_at IS NULL
      WHERE m.owner_id=$1 AND m.thread_id=$4 AND m.hidden_at IS NULL AND m.created_at>=COALESCE((SELECT chat_cleared_at FROM threads WHERE id=$4 AND owner_id=$1),'-infinity') AND ${chatMessageSql} AND ($2::timestamptz IS NULL OR date_trunc('milliseconds',m.created_at) < $2 OR (date_trunc('milliseconds',m.created_at) = $2 AND $3::uuid IS NOT NULL AND m.id < $3))
      ORDER BY date_trunc('milliseconds',m.created_at) DESC,m.id DESC LIMIT 61`,
      [ownerId, query.before ?? null, query.beforeId ?? null, thread.id],
    );
    const page = rows.rows.slice(0, 60);
    return {
      messages: await messageViews(page.reverse()),
      hasMore: rows.rows.length > 60,
    } satisfies MessageHistoryPage;
  });
  app.post<{ Params: { id: string } }>('/api/messages/:id/reaction', async (request) => {
    const { reaction } = z
      .object({ reaction: z.string().max(64).refine(isMessageReaction).nullable() })
      .strict()
      .parse(request.body);
    const react =
      dependencies.reactToMessage ??
      ((id: string, value: MessageReaction | null, wake: boolean, channel: string) =>
        reactToAssistantMessage(id, value, wake, undefined, channel));
    return react(
      z.uuid().parse(request.params.id),
      reaction,
      publicConfiguration().llmReady,
      'web',
    );
  });
  app.post('/api/conversation/reset', async (request) => {
    const capture = snapshotAnalytics(dependencies.analytics);
    const { threadId } = z.object({ threadId: z.uuid() }).strict().parse(request.body);
    return audioMessages.pause(async () => {
      const { previousThreadId, browsers, ...reset } = await resetThread(threadId, capture);
      /* Reset closes the old conversation's browser; it does not throw its profile away. The
         profile holds every sign-in saved in that browser, and a reset is not a request to
         forget them. */
      for (const id of [previousThreadId, ...browsers])
        void dependencies.computer?.clear(id).catch(() => {});
      return reset;
    }, threadId);
  });
  app.get('/api/sessions', async () => ({ sessions: await listSessions() }));
  app.post<{ Params: { id: string } }>('/api/sessions/:id/switch', async (request) => {
    const capture = snapshotAnalytics(dependencies.analytics);
    const { browsers, ...switched } = await switchSession(
      z.uuid().parse(request.params.id),
      capture,
    );
    /* Switching sessions keeps the browser profile of the session being left behind: its logins
       are the owner's, and coming back to that session must not mean signing in again. */
    for (const id of [switched.previousThreadId, ...browsers])
      void dependencies.computer?.clear(id).catch(() => {});
    return switched;
  });
  app.post<{ Params: { id: string } }>('/api/sessions/:id/rename', async (request) => {
    const { name } = z
      .object({ name: z.string().max(200) })
      .strict()
      .parse(request.body);
    return renameSession(z.uuid().parse(request.params.id), name);
  });
  app.delete<{ Params: { id: string } }>('/api/sessions/:id', async (request) => {
    const capture = snapshotAnalytics(dependencies.analytics);
    const { browsers, ...deleted } = await deleteSession(
      z.uuid().parse(request.params.id),
      capture,
    );
    /* Deleting a session deletes the conversation, not the sign-ins saved in its browser. */
    for (const id of browsers) void dependencies.computer?.clear(id).catch(() => {});
    return deleted;
  });
  app.post('/api/conversation/restart-context', async (request) => {
    const { threadId, turnId } = z
      .object({ threadId: z.uuid(), turnId: z.uuid() })
      .strict()
      .parse(request.body);
    return restartChatContext(threadId, turnId);
  });
  app.post('/api/messages', textMessageOptions, async (request) => {
    const arrival = stopSignal();
    const input = messageInput
      .refine((value) => value.text.length > 0 || value.attachmentIds.length > 0)
      .refine(
        (value) =>
          !value.questionAnswer ||
          (Boolean(value.replyToMessageId) && !value.verificationRequestId),
      )
      .refine(
        (value) =>
          !value.approvalAnswer ||
          (Boolean(value.replyToMessageId) &&
            !value.questionAnswer &&
            !value.verificationRequestId &&
            value.attachmentIds.length === 0),
      )
      .parse(request.body);
    const clientMessageId = input.clientMessageId ?? randomUUID();
    if (
      input.text.trim().toLowerCase() === '/clear' &&
      (!input.questionAnswer ||
        ('custom' in input.questionAnswer && input.questionAnswer.custom === true)) &&
      !input.approvalAnswer &&
      !input.verificationRequestId
    ) {
      if (input.attachmentIds.length)
        throw Object.assign(new Error('Send /clear as a text message without attachments.'), {
          statusCode: 400,
        });
      return clearChatContext(input.threadId, clientMessageId);
    }
    const signal = await messageIntakeSignal(arrival, input);
    const verification =
      (input.questionAnswer && !('custom' in input.questionAnswer)) || input.approvalAnswer
        ? undefined
        : await dependencies.verification?.accept(input.text, {
            ...input,
            clientMessageId,
            channel: 'web',
            signal,
          });
    if (verification) return verification;
    if (input.verificationRequestId)
      throw Object.assign(new Error('This verification request is no longer available.'), {
        statusCode: 409,
      });
    if (!publicConfiguration().llmReady)
      throw Object.assign(
        new Error('Configure an agent provider before starting a conversation.'),
        { statusCode: 503 },
      );
    const result = await pool.query(
      'SELECT * FROM artifacts WHERE id=ANY($1::uuid[]) AND owner_id=$2 AND deleting_at IS NULL',
      [input.attachmentIds, ownerId],
    );
    if (result.rowCount !== input.attachmentIds.length)
      throw Object.assign(new Error('An attachment is unavailable.'), { statusCode: 400 });
    const submitted = await (dependencies.submitMessage ?? submitUserMessage)(
      input.text,
      input.attachmentIds.map((id) =>
        artifactView(result.rows.find((artifact) => artifact.id === id)!),
      ),
      {
        channel: 'web',
        displayText: input.displayText,
        replyToMessageId: input.replyToMessageId,
        replyQuote: input.replyQuote,
        seenMessageId: input.seenMessageId,
        threadId: input.threadId,
        chatClearedAt: input.chatClearedAt,
        clientMessageId,
        questionAnswer: input.questionAnswer,
        approvalAnswer: input.approvalAnswer,
        stopSignal: arrival,
      },
    );
    return {
      ...submitted,
      ...(input.displayText !== undefined ? { displayText: input.displayText } : {}),
    };
  });
  app.post('/api/thread/stop', () => {
    const capture = snapshotAnalytics(dependencies.analytics);
    return audioMessages.pause(async () => {
      const { browsers } = await stopThread(capture);
      await Promise.allSettled(browsers.map((id) => dependencies.computer?.clear(id)));
      return { ok: true };
    });
  });
  app.get('/api/events', async (_request, reply) => {
    reply.hijack();
    streams.add(reply.raw);
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event: ServerEvent) => {
      const payload =
        event.type === 'refresh'
          ? { type: 'refresh' }
          : event.type === 'activity' && event.ownerId === ownerId
            ? { type: 'activity', items: event.items }
            : event.type === 'delta' && event.ownerId === ownerId && event.channel === 'web'
              ? {
                  type: 'delta',
                  threadId: event.threadId,
                  turnId: event.turnId,
                  text: event.text,
                  streamId: event.streamId,
                  done: event.done,
                }
              : undefined;
      if (payload && !reply.raw.destroyed) reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    send({ type: 'refresh' });
    events.on('event', send);
    const timer = setInterval(() => reply.raw.write(': keepalive\n\n'), 15000);
    reply.raw.on('close', () => {
      streams.delete(reply.raw);
      clearInterval(timer);
      events.off('event', send);
    });
  });
  app.post('/api/uploads', async (request) => {
    const file = await request.file();
    if (!file) throw Object.assign(new Error('Choose a file to upload.'), { statusCode: 400 });
    return artifacts.storeUpload(await file.toBuffer(), file.filename, file.mimetype);
  });
  app.post('/api/uploads/renew', async (request) => {
    const { ids } = z
      .object({ ids: z.array(z.uuid()).max(100) })
      .strict()
      .parse(request.body);
    return artifacts.renewUploads(ids);
  });
  app.get<{ Params: { id: string } }>('/api/artifacts/:id/metadata', async (request, reply) => {
    const { rows } = await pool.query(
      'SELECT * FROM artifacts WHERE id=$1 AND owner_id=$2 AND deleting_at IS NULL',
      [z.uuid().parse(request.params.id), ownerId],
    );
    if (!rows[0]) return reply.code(404).send({ error: 'File not found.' });
    return artifactView(rows[0]);
  });
  app.get<{ Params: { id: string } }>('/api/artifacts/:id', async (request, reply) => {
    const result = await pool.query(
      'SELECT * FROM artifacts WHERE id=$1 AND owner_id=$2 AND deleting_at IS NULL',
      [z.uuid().parse(request.params.id), ownerId],
    );
    const file = result.rows[0];
    if (!file) return reply.code(404).send({ error: 'File not found.' });
    const inline =
      /^(image\/(png|jpeg|webp|gif|avif|bmp|svg\+xml)|audio\/(mpeg|wav|x-wav|webm|ogg|mp4|aac|flac)|video\/(mp4|webm|ogg)|application\/pdf)$/.test(
        file.mime_type,
      );
    reply
      .header('Content-Type', file.mime_type)
      .header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Accept-Ranges', 'bytes')
      .header(
        'Content-Disposition',
        `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      )
      .header('Content-Security-Policy', "default-src 'none'; sandbox");
    const range = request.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      const start = match?.[1] ? Number(match[1]) : Math.max(0, file.size - Number(match?.[2]));
      const end =
        match?.[1] && match[2] ? Math.min(Number(match[2]), file.size - 1) : file.size - 1;
      if (
        !match ||
        (!match[1] && !match[2]) ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        start > end ||
        start >= file.size
      )
        return reply.code(416).header('Content-Range', `bytes */${file.size}`).send();
      return reply
        .code(206)
        .header('Content-Range', `bytes ${start}-${end}/${file.size}`)
        .header('Content-Length', end - start + 1)
        .send((await artifacts.readArtifact(file.id)).subarray(start, end + 1));
    }
    reply.header('Content-Length', file.size);
    return reply.send(await artifacts.readArtifact(file.id));
  });
  async function readCurrentBrowser() {
    const thread = await activeThread(pool);
    const latest = await pool.query(
      `SELECT u.session_id AS "browserId",left(COALESCE(m.text,u.prompt),100) AS title,u.status,COALESCE(e.created_at,u.created_at) AS "lastActivityAt"
       FROM turns u LEFT JOIN messages m ON m.id=u.message_id
       LEFT JOIN LATERAL (SELECT created_at FROM turn_events WHERE turn_id=u.id AND type IN ('tool_start','tool_complete') AND (summary='browser' OR summary LIKE 'browser %') ORDER BY created_at DESC LIMIT 1) e ON true
       WHERE u.owner_id=$1 AND u.thread_id=$2 AND e.created_at IS NOT NULL
       ORDER BY e.created_at IS NULL,COALESCE(e.created_at,u.created_at) DESC LIMIT 1`,
      [ownerId, thread.id],
    );
    const row = latest.rows[0];
    if (!row) {
      /* The owner opened the browser from the panel, so there is no turn to point at. The browser
         is the process Lume started on the copy of the profile, and the session is reported only
         while that process is there: once it has gone the panel is told there is no browser, so it
         offers to open one again instead of streaming a session that no longer exists. */
      if (manualBrowsers.has(thread.id)) {
        const attach = dependencies.chromeAttach;
        /* No attach in this build means nothing can ask, and the session is left alone. */
        const alive = attach ? (await attach.pid().catch(() => undefined)) !== undefined : true;
        const manual = manualBrowsers.session(thread.id, alive);
        if (manual) return manual;
      }
      return undefined;
    }
    return {
      browserId: row.browserId as string,
      title: row.title,
      status: row.status,
      lastActivityAt: row.lastActivityAt,
    };
  }
  app.get('/api/browser', async () => ({ currentBrowser: (await readCurrentBrowser()) ?? null }));
  /* Which browser the user picked, and where its live view is. Lume's own browser is streamed
     by the KasmVNC viewer that runs beside Chromium in the browser container; the separate Kasm
     browser is the KasmVNC session already running on this computer. When neither viewer is
     configured the page falls back to the screencast. */
  const kasmBrowser = resolveBrowserBackend({ ...process.env, NOD_BROWSER_BACKEND: 'kasmvnc' });
  app.get('/api/browser/backend', async () => ({
    backend: await readBrowserBackend(dataRoot),
    available: {
      lume: true,
      kasm:
        kasmBrowser.backend === 'kasmvnc'
          ? (await probeKasmvncBrowser(kasmBrowser.cdpUrl)).ok
          : false,
      chrome: (await dependencies.chromeAttach?.status())?.available ?? false,
    },
  }));
  app.post('/api/browser/backend', async (request, reply) => {
    const body = z.object({ backend: browserBackend }).strict().safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ error: 'Choose Lume, the Kasm browser or your own Chrome.' });
    if (body.data.backend === 'chrome') {
      const attach = await dependencies.chromeAttach?.status();
      if (!attach?.available)
        return reply.code(409).send({
          error: attach?.reason ?? 'Chrome is not reachable from Lume yet.',
        });
    }
    if (body.data.backend === 'kasm') {
      if (kasmBrowser.backend !== 'kasmvnc')
        return reply.code(409).send({ error: 'The Kasm browser is not set up on this computer.' });
      const probe = await probeKasmvncBrowser(kasmBrowser.cdpUrl);
      if (!probe.ok)
        return reply.code(409).send({ error: 'Start the Kasm browser first, then switch to it.' });
    }
    return { backend: await writeBrowserBackend(dataRoot, body.data.backend) };
  });
  /* The browser in the panel: the owner's Chrome on a copy of their profile, opened by the panel
     itself rather than by a task. The session belongs to the thread, so closing the panel only
     closes a view of it. */
  app.post('/api/browser/open', async (_request, reply) => {
    const attach = dependencies.chromeAttach;
    const computer = dependencies.computer;
    if (!attach || !computer)
      return reply.code(409).send({ error: 'Your Chrome is not available in this build.' });
    const thread = await activeThread(pool);
    try {
      await attach.endpoint();
    } catch (error) {
      return reply
        .code(409)
        .send({ error: error instanceof Error ? error.message : 'Chrome could not be started.' });
    }
    await writeBrowserBackend(dataRoot, 'chrome');
    /* A session that is already open is the panel's browser: opening another page in it would take
       the page out from under whoever is using it. */
    const open = await readCurrentBrowser();
    if (open) {
      manualBrowsers.mark(thread.id, open.lastActivityAt);
      return { backend: 'chrome', browserId: open.browserId };
    }
    try {
      await computer.act(thread.id, { action: 'open', url: 'https://www.google.com/' });
    } catch (error) {
      return reply
        .code(409)
        .send({ error: error instanceof Error ? error.message : 'The browser did not open.' });
    }
    manualBrowsers.mark(thread.id);
    return { backend: 'chrome', browserId: thread.id };
  });
  /* The Chrome window the panel is a view of. Hiding it keeps the browser and its tabs running;
     showing it puts the same window back in front. */
  app.get('/api/browser/window', async () => {
    const attach = dependencies.chromeAttach;
    if (!attach) return { available: false, reason: 'Your Chrome is not available in this build.' };
    return attach.window();
  });
  app.post('/api/browser/window', async (request, reply) => {
    const attach = dependencies.chromeAttach;
    if (!attach) return reply.code(409).send({ error: 'Your Chrome is not available in this build.' });
    const body = z.object({ action: z.enum(['show', 'hide']) }).strict().safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'Choose show or hide.' });
    const show = body.data.action === 'show';
    const state = await attach.setWindow(show);
    if (!state.available) return reply.code(409).send({ error: state.reason ?? 'Chrome has no window to move.' });
    /* The window the owner just brought forward is the browser a task should use, so the choice is
       written the same way the switch writes it. Hiding a window changes nothing about the choice. */
    if (show) await writeBrowserBackend(dataRoot, 'chrome');
    return state;
  });
  /* The owner's own Chrome: whether Chrome's debugging endpoint is there right now, and the
     steps that turn it on. The switch in Chrome and the Allow dialog are the only things the
     owner has to do, so the window shows them rather than a folder and a token. */
  app.get('/api/chrome-bridge', async () => {
    const attach = dependencies.chromeAttach;
    if (!attach) return { available: false, connected: false, steps: [] };
    const current = await attach.status();
    return { ...current, steps: [...attach.steps] };
  });
  app.get('/api/browser/view', async () => {
    const backend = await readBrowserBackend(dataRoot);
    /* Only a browser that has a viewer beside it is framed, and only the container's viewer is
       expected to answer. The owner's own Chrome and the Kasm session keep the screenshot view
       without an error line about a port that was never meant to answer. */
    return resolveBrowserView({
      backend,
      viewerUrl: process.env.BROWSER_VIEW_URL?.trim() || null,
      kasmViewer: kasmBrowser.backend === 'kasmvnc' ? kasmBrowser.viewerUrl : null,
      probe: async (url) => {
        try {
          const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
          if (!response.ok)
            return { ok: false as const, detail: `it answered with status ${response.status}` };
          return { ok: true as const };
        } catch (error) {
          return {
            ok: false as const,
            detail: error instanceof Error ? error.message : 'unknown error',
          };
        }
      },
    });
  });
  async function credentialEntryOpen(threadId: string, sessionId: string) {
    const latest = await pool.query(
      "SELECT status,waiting_reason FROM turns WHERE owner_id=$1 AND thread_id=$2 AND session_id=$3 AND status<>'queued' ORDER BY created_at DESC,id DESC LIMIT 1",
      [ownerId, threadId, sessionId],
    );
    return latest.rows[0]?.status === 'waiting' && latest.rows[0].waiting_reason === 'credentials';
  }
  // 'manual' is the Browser button in the top bar: the user takes the current browser
  // without a waiting task. It refuses while a password is being typed, like the screenshot.
  async function handoffBrowser(turnId: string) {
    if (turnId === manualBrowser) {
      const current = await readCurrentBrowser();
      if (!current) return undefined;
      const thread = await activeThread(pool);
      return (await credentialEntryOpen(thread.id, current.browserId))
        ? undefined
        : current.browserId;
    }
    const latest = await pool.query(
      `SELECT u.handoff_browser_id FROM turns u
       JOIN threads th ON th.id=u.thread_id AND th.owner_id=u.owner_id
       WHERE u.owner_id=$1 AND u.id=$2 AND th.archived_at IS NULL AND ${activeHandoffSql}`,
      [ownerId, turnId],
    );
    return latest.rows[0]?.handoff_browser_id as string | undefined;
  }
  const handoffClosed = 'The browser opens here when Lume hands it to you.';
  const handoffRef = z.union([z.uuid(), z.literal(manualBrowser)]);
  async function readBrowserScreen(reply: FastifyReply) {
    const thread = await activeThread(pool);
    const browserId = (await readCurrentBrowser())?.browserId ?? thread.id;
    const blocked = () => credentialEntryOpen(thread.id, browserId);
    const paused = 'Browser observations are paused during credential entry.';
    if (await blocked()) return reply.code(423).send({ error: paused });
    let screen: Buffer | null | undefined;
    try {
      screen = await dependencies.computer?.screenshot(browserId);
    } catch (error) {
      const message =
        error instanceof BrowserActionError ? browserErrorMessage(error.code) : undefined;
      if (message && error instanceof BrowserActionError)
        return reply.code(409).send({ code: error.code, error: message });
      throw error;
    }
    const current = await activeThread(pool);
    if (current.id !== thread.id)
      return reply.code(409).send({ error: 'The browser session changed. Request a new view.' });
    if (await blocked()) return reply.code(423).send({ error: paused });
    if (!screen) return reply.code(404).send({ error: 'There is no browser screen yet.' });
    const screenStatus = dependencies.computer?.screenStatus(browserId);
    reply.header('X-Screen-State', screenStatus?.state ?? 'live');
    if (screenStatus?.capturedAt) reply.header('X-Screen-Captured-At', screenStatus.capturedAt);
    return reply.type('image/png').send(screen);
  }
  app.get('/api/browser/screen', (_request, reply) => readBrowserScreen(reply));
  // The Browser page's live view: the same screencast the hand-over panel uses, sent as
  // length-prefixed JPEG frames, paced by the connection itself. The page falls back to the
  // one-screenshot-a-second route above when this answers an error.
  app.get('/api/browser/stream', async (_request, reply) => {
    const view = dependencies.computer?.view;
    if (!view) return reply.code(404).send({ error: 'The browser is unavailable.' });
    const thread = await activeThread(pool);
    const browserId = (await readCurrentBrowser())?.browserId ?? thread.id;
    if (await credentialEntryOpen(thread.id, browserId))
      return reply
        .code(423)
        .send({ error: 'Browser observations are paused during credential entry.' });
    const controller = new AbortController();
    reply.raw.on('close', () => controller.abort());
    const frames = view(browserId, controller.signal)[Symbol.asyncIterator]();
    const opening = setTimeout(() => controller.abort(), 10_000);
    let first: IteratorResult<Buffer>;
    try {
      first = await frames.next().catch(() => ({ done: true as const, value: undefined }));
    } finally {
      clearTimeout(opening);
    }
    if (first.done || controller.signal.aborted) {
      controller.abort();
      return reply.code(409).send({ error: 'The browser view did not start.' });
    }
    const check = setInterval(
      () =>
        void (async () => {
          const current = await activeThread(pool);
          const id = (await readCurrentBrowser())?.browserId ?? current.id;
          if (current.id !== thread.id || id !== browserId) return controller.abort();
          if (await credentialEntryOpen(thread.id, browserId)) controller.abort();
        })().catch(() => controller.abort()),
      1000,
    );
    reply.hijack();
    streams.add(reply.raw);
    reply.raw.on('close', () => streams.delete(reply.raw));
    reply.raw.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Accel-Buffering': 'no',
    });
    try {
      let next: IteratorResult<Buffer> = first;
      while (!next.done && !controller.signal.aborted) {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(next.value.length);
        reply.raw.write(length);
        if (!reply.raw.write(next.value))
          await new Promise((resolve) => {
            reply.raw.once('drain', resolve);
            reply.raw.once('close', resolve);
          });
        if (controller.signal.aborted) break;
        next = await frames.next();
      }
    } catch {
      // The stream ends; the page falls back to screenshots.
    } finally {
      clearInterval(check);
      controller.abort();
      void frames.return?.().catch(() => {});
      reply.raw.end();
    }
  });
  app.get('/api/browser-handoff/stream', async (request, reply) => {
    const view = dependencies.computer?.view;
    if (!view) return reply.code(404).send({ error: 'The browser is unavailable.' });
    const { turnId, view: viewId } = z
      .object({ turnId: handoffRef, view: z.string().min(1).max(120).optional() })
      .parse(request.query);
    const browserId = await handoffBrowser(turnId);
    if (!browserId) return reply.code(423).send({ error: handoffClosed });
    const controller = new AbortController();
    reply.raw.on('close', () => controller.abort());
    const open = () => view(browserId, controller.signal)[Symbol.asyncIterator]();
    let frames = open();
    let closed = false;
    let timedOut = false;
    const check = setInterval(
      () =>
        void handoffBrowser(turnId).then(
          (open) => {
            if (open === browserId) return;
            closed = true;
            controller.abort();
          },
          () => controller.abort(),
        ),
      1000,
    );
    async function firstFrame() {
      const opening = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 10_000);
      let abortOpening = () => {};
      try {
        return await Promise.race([
          new Promise<IteratorResult<Buffer>>((resolve) => {
            abortOpening = () => resolve({ done: true, value: undefined });
            controller.signal.addEventListener('abort', abortOpening, { once: true });
            if (controller.signal.aborted) abortOpening();
          }),
          frames.next().catch(() => ({ done: true as const, value: undefined })),
        ]);
      } finally {
        clearTimeout(opening);
        controller.signal.removeEventListener('abort', abortOpening);
      }
    }
    try {
      let next = await firstFrame();
      if (closed) return reply.code(423).send({ error: handoffClosed });
      if (next.done)
        return reply.code(409).send({
          error: timedOut
            ? 'The browser view did not start. Try opening it again.'
            : "Lume's browser is not showing a page.",
        });
      if ((await handoffBrowser(turnId)) !== browserId)
        return reply.code(423).send({ error: handoffClosed });
      if (controller.signal.aborted) return;
      reply.hijack();
      streams.add(reply.raw);
      reply.raw.on('close', () => streams.delete(reply.raw));
      reply.raw.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Accel-Buffering': 'no',
      });
      while (!next.done && !controller.signal.aborted) {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(next.value.length);
        /* Frames go out as they arrive. The view keeps one frame in flight and drops any
           frame the client did not draw, so waiting here for an acknowledgement only added a
           round trip per frame and made the panel feel heavy. */
        reply.raw.write(length);
        if (!reply.raw.write(next.value))
          await new Promise((resolve) => {
            reply.raw.once('drain', resolve);
            reply.raw.once('close', resolve);
          });
        if (controller.signal.aborted) break;
        next = await frames.next();
        if (next.done && !controller.signal.aborted) {
          frames = open();
          next = await firstFrame();
        }
      }
    } catch (error) {
      if (!reply.raw.headersSent) throw error;
    } finally {
      clearInterval(check);
      controller.abort();
      void frames.return?.().catch(() => {});
      if (reply.raw.headersSent) reply.raw.end();
    }
  });
  app.post('/api/browser-handoff/frame-ack', async (request, reply) => {
    const { turnId, view } = z
      .object({ turnId: handoffRef, view: z.string().min(1).max(120) })
      .strict()
      .parse(request.body);
    const pending = browserFrameAcks.get(view);
    if (!pending || pending.turnId !== turnId)
      return reply.code(409).send({ error: 'The browser frame is no longer waiting.' });
    if ((await handoffBrowser(turnId)) !== pending.browserId)
      return reply.code(423).send({ error: handoffClosed });
    pending.acknowledge();
    return { ok: true };
  });
  app.post('/api/browser-handoff', async (request, reply) => {
    const body = z
      .object({ turnId: handoffRef, inputs: browserHandoffInputs })
      .strict()
      .safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ error: 'Send pointer, wheel, key, text or copy input.' });
    const control = dependencies.computer?.control;
    if (!control) return reply.code(404).send({ error: 'The browser is unavailable.' });
    const browserId = await handoffBrowser(body.data.turnId);
    if (!browserId) return reply.code(423).send({ error: handoffClosed });
    try {
      let copiedText: string | undefined;
      for (const input of body.data.inputs) {
        if ((await handoffBrowser(body.data.turnId)) !== browserId)
          return reply.code(423).send({ error: handoffClosed });
        const result = await control(browserId, input);
        if (input.type === 'copy') copiedText = typeof result === 'string' ? result : undefined;
      }
      if ((await handoffBrowser(body.data.turnId)) !== browserId)
        return reply.code(423).send({ error: handoffClosed });
      return { ok: true, ...(copiedText === undefined ? {} : { copiedText }) };
    } catch (error) {
      const code = error instanceof BrowserActionError ? error.code : undefined;
      return reply.code(409).send({
        error:
          browserErrorMessage(code) ??
          'The browser did not finish that input. Check the page before trying again.',
      });
    }
  });
  app.post('/api/browser-handoff/done', async (request, reply) => {
    const body = z.object({ turnId: handoffRef }).strict().safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'Choose a browser handoff.' });
    if (body.data.turnId === manualBrowser) return { ok: true };
    if (!(await resumeAfterHandoff(body.data.turnId)))
      return reply.code(423).send({ error: handoffClosed });
    return { ok: true };
  });
  app.post('/api/browser-handoff/navigate', async (request, reply) => {
    const body = z
      .object({ turnId: handoffRef, action: z.enum(['back', 'reload']) })
      .strict()
      .safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'Choose back or reload.' });
    const act = dependencies.computer?.act;
    if (!act) return reply.code(404).send({ error: 'The browser is unavailable.' });
    const browserId = await handoffBrowser(body.data.turnId);
    if (!browserId) return reply.code(423).send({ error: handoffClosed });
    try {
      await act(browserId, { action: body.data.action });
    } catch (error) {
      const code = error instanceof BrowserActionError ? error.code : undefined;
      return reply
        .code(409)
        .send({ error: browserErrorMessage(code) ?? 'The page did not finish loading.' });
    }
    return { ok: true };
  });
  /* The Instinct control channel's browser verb: the same questions the in-app browser answers,
     through the same guards. Nothing here is new power over the browser - the user sees every
     action happen in the browser window he is looking at, and a screenshot never crosses the
     bridge because that pipe carries text frames only. */
  app.post('/api/instinct-browser', async (request, reply) => {
    const parsed = z
      .object({
        op: z.enum(['state', 'open', 'snapshot', 'act']),
        url: z.string().trim().max(2048).optional(),
        action: z
          .enum([
            'click',
            'fill',
            'type',
            'press',
            'scroll',
            'select',
            'check',
            'uncheck',
            'hover',
            'back',
            'forward',
            'reload',
            'tab_list',
            'tab_switch',
            'wait',
          ])
          .optional(),
        selector: z.string().max(2000).optional(),
        text: z.string().max(4000).optional(),
        key: z.string().max(40).optional(),
        tabId: z.string().max(120).optional(),
        direction: z.enum(['up', 'down']).optional(),
        amount: z.number().int().min(1).max(5000).optional(),
        offset: z.number().int().min(0).optional(),
        load: z.enum(['load', 'domcontentloaded', 'networkidle']).optional(),
        waitMs: z.number().int().min(0).max(120_000).optional(),
      })
      .strict()
      .safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ error: 'That browser request was not understood.' });
    const computer = dependencies.computer;
    if (!computer) return reply.code(404).send({ error: 'The browser is unavailable.' });
    const input = parsed.data;
    const thread = await activeThread(pool);
    const browserId = (await readCurrentBrowser())?.browserId ?? thread.id;
    if (await credentialEntryOpen(thread.id, browserId))
      return reply
        .code(423)
        .send({ error: 'Browser observations are paused during credential entry.' });
    if (input.op === 'state') {
      const status = computer.screenStatus(browserId);
      return { browserId, state: status.state, capturedAt: status.capturedAt ?? null };
    }
    // A password or a card number is never typed by Instinct, whatever the page calls its field.
    const secretField = /pass(word|code)|card|cvc|cvv|security.?code|iban|one.?time|otp/i;
    if (
      ['fill', 'type', 'select'].includes(input.action ?? '') &&
      secretField.test(input.selector ?? '')
    )
      return reply.code(400).send({
        error: 'That field holds a password or a card number, so Instinct cannot type in it.',
      });
    if (input.op === 'open' && !input.url)
      return reply.code(400).send({ error: 'Opening the browser needs a url.' });
    const action: BrowserAction =
      input.op === 'open'
        ? { action: 'open', ...(input.url ? { url: input.url } : {}) }
        : input.op === 'snapshot'
          ? {
              action: 'snapshot',
              ...(input.selector ? { selector: input.selector } : {}),
              ...(input.offset !== undefined ? { offset: input.offset } : {}),
            }
          : {
              action: input.action ?? 'snapshot',
              ...(input.selector ? { selector: input.selector } : {}),
              ...(input.text ? { text: input.text } : {}),
              ...(input.key ? { key: input.key } : {}),
              ...(input.tabId ? { tabId: input.tabId } : {}),
              ...(input.direction ? { direction: input.direction } : {}),
              ...(input.amount ? { amount: input.amount } : {}),
              ...(input.load ? { load: input.load } : {}),
              ...(input.waitMs !== undefined ? { waitMs: input.waitMs } : {}),
              ...(input.url && input.action === 'wait' ? { url: input.url } : {}),
            };
    try {
      const observation = await computer.act(browserId, action);
      // The Browser page only shows a session that a turn event names, so a step Instinct takes
      // here records one like a browser tool call does. A failure to record must never fail the
      // step itself.
      try {
        await recordInstinctBrowserUse((sql, values) => pool.query(sql, values), {
          ownerId,
          threadId: thread.id,
          browserId,
        });
      } catch (error) {
        console.warn(
          JSON.stringify({
            event: 'instinct_browser_record_failed',
            reason: error instanceof Error ? error.message : String(error),
          }),
        );
      }
      return { url: observation.url, text: observation.text.slice(0, 200_000) };
    } catch (error) {
      const code = error instanceof BrowserActionError ? error.code : undefined;
      const message = browserErrorMessage(code) ?? 'The browser did not finish that action.';
      // The daemon's own words are the only thing that says why a step failed: the container
      // is stopped, the page is gone, Chromium would not launch. Keep them, on one short line.
      const reason = (error instanceof Error ? error.message : '').replace(/\s+/g, ' ').trim();
      const detail = reason && !message.includes(reason) ? ` ${reason.slice(0, 240)}` : '';
      return reply.code(409).send({ error: `${message}${detail}` });
    }
  });
  return app;
}
