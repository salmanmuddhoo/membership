// The one way a /api/v1/member endpoint is defined (docs/member-app.md).
//
// The counterpart of defineEndpoint (lib/api/endpoint.ts) for the member
// app: same descriptor, same envelope, same rate limiter and log line, but
// the caller is resolved from a bearer token to a MemberPrincipal rather
// than from the staff cookie to a Principal — or, for the handful of public
// endpoints that create a session, not resolved at all. There is no
// permission check because a member has no permissions: every handler is
// scoped to "this caller's own record" by construction, and an endpoint that
// needs a permission is a staff endpoint and belongs in defineEndpoint.
import type { APIContext } from 'astro';
import {
  apiError,
  ApiError,
  apiSuccess,
  correlationIdFrom,
  type ErrorCode,
} from '../api/envelope';
import type { EndpointDescriptor, Endpoint } from '../api/endpoint';
import { checkRateLimit } from '../api/rate-limit';
import { ApplicationError } from '../applications/capture';
import { getMemberAddressLimits, MemberConfigError } from '../config';
import { DatabaseUnavailableError, isInvalidReference } from '../db/pool';
import { DocumentError } from '../documents/documents';
import { GraphError, graphFailureMessage } from '../documents/graph';
import { UploadRejected } from '../documents/upload';
import { CodeDeliveryError } from './otp';
import {
  resolveMemberSession,
  waitPhrase,
  type MemberPrincipal,
} from './identity';
import { clientAddress } from '../client-address';

export interface MemberEndpointDescriptor extends Omit<
  EndpointDescriptor,
  'permission' | 'caller'
> {
  caller: 'member' | 'public';
}

export interface MemberRequestContext<
  Caller extends 'member' | 'public' = 'member',
> {
  // Present for caller 'member'; null for a public endpoint.
  member: Caller extends 'member' ? MemberPrincipal : null;
  correlationId: string;
  clientIp: string | null;
  context: APIContext;
  // The Idempotency-Key header, present whenever the descriptor says the
  // endpoint is idempotent (the wrapper refuses the request without one),
  // and null otherwise — the same contract as the staff API (S-1308).
  idempotencyKey: string | null;
  // Read and parse the JSON body, or fail as validation_failed.
  body<T>(): Promise<T>;
}

export type MemberEndpointHandler<Caller extends 'member' | 'public'> = (
  ctx: MemberRequestContext<Caller>
) => Promise<Response>;

// A public endpoint is limited per address only against a flood: thousands of
// phones on mobile data share one address, so a ceiling meant for one caller
// turned members away in their hundreds (docs/launch-day.md). What guards a
// code is counted per member and per code (identity.ts). A member endpoint
// is limited per session at the staff API's own generous default.
const publicLimit = () => ({
  max: getMemberAddressLimits().perMinute,
  windowSeconds: 60,
});

// Errors the business modules throw, mapped to the envelope. Anything not
// listed is a defect and becomes internal_error with the detail in the log.
function toApiError(error: unknown): ApiError | null {
  if (error instanceof ApiError) return error;
  if (error instanceof ApplicationError) {
    const code: ErrorCode =
      error.reason === 'not_found'
        ? 'not_found'
        : error.reason === 'locked'
          ? 'conflict'
          : error.reason === 'forbidden'
            ? 'forbidden'
            : 'validation_failed';
    return new ApiError(code, error.message);
  }
  if (error instanceof DocumentError) {
    const code: ErrorCode =
      error.reason === 'not_found'
        ? 'not_found'
        : error.reason === 'conflict'
          ? 'conflict'
          : 'validation_failed';
    return new ApiError(code, error.message);
  }
  if (error instanceof UploadRejected) {
    return new ApiError('validation_failed', error.message, {
      file: [error.reason],
    });
  }
  if (error instanceof GraphError) {
    return new ApiError('service_unavailable', graphFailureMessage(error));
  }
  if (error instanceof CodeDeliveryError) {
    return new ApiError('service_unavailable', error.message);
  }
  if (error instanceof MemberConfigError) {
    // The detail names an environment variable; that is for the operator's
    // log, not the phone.
    return new ApiError(
      'service_unavailable',
      'The member app is not fully configured on this environment. Please ' +
        'tell an administrator.'
    );
  }
  if (isInvalidReference(error)) return new ApiError('not_found');
  if (error instanceof DatabaseUnavailableError) {
    return new ApiError('service_unavailable');
  }
  return null;
}

function logRequest(fields: {
  correlationId: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  actor: string;
  code?: ErrorCode;
}): void {
  console.info(JSON.stringify({ kind: 'api', ...fields }));
}

export function defineMemberEndpoint<Caller extends 'member' | 'public'>(
  descriptor: MemberEndpointDescriptor & { caller: Caller },
  handler: MemberEndpointHandler<Caller>
): Endpoint {
  const full: EndpointDescriptor = { ...descriptor, permission: null };

  return {
    descriptor: full,
    handler: async (context: APIContext): Promise<Response> => {
      const started = Date.now();
      const correlationId = correlationIdFrom(context.request.headers);
      const path = new URL(context.request.url).pathname;
      const clientIp = clientAddress(context.request.headers);

      const finish = (response: Response, actor: string, code?: ErrorCode) => {
        logRequest({
          correlationId,
          method: descriptor.method,
          path,
          status: response.status,
          durationMs: Date.now() - started,
          actor,
          ...(code ? { code } : {}),
        });
        return response;
      };

      let member: MemberPrincipal | null = null;
      let actor = 'anonymous';
      let limitSubject: string;
      let limit: { max?: number; windowSeconds?: number } = {};

      if (descriptor.caller === 'member') {
        try {
          member = await resolveMemberSession(
            context.request.headers.get('authorization')
          );
        } catch (error) {
          const mapped = toApiError(error);
          if (mapped) {
            // Logged with its cause, as in the handler's catch below: the
            // phone is told only that the app is not configured, and this
            // line is where the operator reads which setting is missing.
            if (mapped.code === 'service_unavailable') {
              console.error(
                JSON.stringify({
                  kind: 'api-error',
                  correlationId,
                  path,
                  code: mapped.code,
                }),
                error
              );
            }
            return finish(
              apiError(mapped.code, correlationId, mapped.message),
              actor,
              mapped.code
            );
          }
          console.error(
            JSON.stringify({ kind: 'api-error', correlationId, path }),
            error
          );
          // Named in the log line as well as answered, the same as the
          // handler's own catch below: a line with no code reads like an
          // ordinary request that happened to 500, and is the one line
          // anybody grepping for a failure most needs to find.
          return finish(
            apiError('internal_error', correlationId),
            actor,
            'internal_error'
          );
        }
        if (!member) {
          return finish(
            apiError('unauthenticated', correlationId, 'Sign in to continue.'),
            actor,
            'unauthenticated'
          );
        }
        actor = `member-session:${member.sessionId}`;
        limitSubject = `member-session:${member.sessionId}`;
      } else {
        limitSubject = `member-public:${clientIp ?? 'unknown'}`;
        limit = publicLimit();
      }

      const rate = await checkRateLimit(limitSubject, correlationId, limit);
      if (!rate.allowed) {
        return finish(
          apiError(
            'rate_limited',
            correlationId,
            `Too many attempts. Please wait ${waitPhrase(
              rate.retryAfterSeconds
            )} and try again.`,
            undefined,
            { 'retry-after': String(rate.retryAfterSeconds) }
          ),
          actor,
          'rate_limited'
        );
      }

      const rawKey = context.request.headers.get('idempotency-key')?.trim();
      const idempotencyKey = rawKey ? rawKey.slice(0, 128) : null;
      if (descriptor.idempotent && !idempotencyKey) {
        return finish(
          apiError(
            'validation_failed',
            correlationId,
            'An Idempotency-Key header is required.'
          ),
          actor,
          'validation_failed'
        );
      }

      const body = async <T>(): Promise<T> => {
        const parsed = (await context.request
          .json()
          .catch(() => null)) as T | null;
        if (parsed === null || typeof parsed !== 'object') {
          throw new ApiError('validation_failed', 'A JSON body is required.');
        }
        return parsed;
      };

      try {
        const response = await handler({
          member: member as MemberRequestContext<Caller>['member'],
          correlationId,
          clientIp,
          context,
          idempotencyKey,
          body,
        });
        return finish(response, actor);
      } catch (error) {
        const mapped = toApiError(error);
        if (mapped) {
          if (
            mapped.code === 'service_unavailable' ||
            mapped.code === 'internal_error'
          ) {
            console.error(
              JSON.stringify({
                kind: 'api-error',
                correlationId,
                path,
                code: mapped.code,
              }),
              error
            );
          }
          return finish(
            apiError(
              mapped.code,
              correlationId,
              mapped.message,
              mapped.details
            ),
            actor,
            mapped.code
          );
        }
        console.error(
          JSON.stringify({
            kind: 'api-error',
            correlationId,
            path,
            method: descriptor.method,
          }),
          error
        );
        return finish(
          apiError('internal_error', correlationId),
          actor,
          'internal_error'
        );
      }
    },
  };
}

export { apiSuccess, ApiError };
