const { nanoid } = require('nanoid');
const { logger } = require('@librechat/data-schemas');
const { EModelEndpoint } = require('librechat-data-provider');
const {
  isValidationFailure,
  AgentRunEnvelopeError,
  createAgentRunEnvelope,
  validateResponseRequest,
  createAgentModelHandlers,
  createRemoteAgentExecutor,
  sendResponsesErrorResponse,
  withResponsePersistenceErrors,
  createStoredForegroundResponseReader,
  MCP_AUTHORIZATIONS_HEADER,
  MCPRequestAuthorizationError,
  parseMCPRequestAuthorizations,
  assertMCPRequestAuthorizationsUsed,
} = require('@librechat/api');
const { findAccessibleResources } = require('~/server/services/PermissionService');
const remoteAgentPorts = require('~/server/controllers/agents/remote');
const db = require('~/models');

const executor = createRemoteAgentExecutor(remoteAgentPorts.deps);

/**
 * Open Responses ingress adapter for agents.
 * Authentication and remote-agent authorization have already run in route middleware.
 *
 * POST /v1/responses
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
const createResponse = async (req, res) => {
  const receivedAt = Date.now();
  const validation = validateResponseRequest(req.body, {
    agent: req.agent,
    toolSchemaLimits: req.config?.endpoints?.[EModelEndpoint.agents]?.responsesToolSchemaLimits,
  });
  if (isValidationFailure(validation)) {
    return sendResponsesErrorResponse(res, 400, validation.error);
  }

  const authorizationsHeader = req.headers?.[MCP_AUTHORIZATIONS_HEADER];
  if (
    authorizationsHeader != null &&
    req.config?.endpoints?.[EModelEndpoint.agents]?.remoteApi?.mcpAuthorizations?.enabled !== true
  ) {
    return sendResponsesErrorResponse(
      res,
      400,
      'Request-scoped MCP authorizations are disabled',
      'invalid_request',
      'mcp_authorizations_disabled',
    );
  }
  let mcpRequestAuthorizations;
  try {
    mcpRequestAuthorizations = parseMCPRequestAuthorizations(authorizationsHeader);
  } catch (error) {
    if (error instanceof MCPRequestAuthorizationError) {
      return sendResponsesErrorResponse(res, 400, error.message, 'invalid_request', error.code);
    }
    throw error;
  }

  let envelope;
  try {
    envelope = createAgentRunEnvelope({
      protocol: 'responses',
      requestId: req.requestId ?? req.id ?? `agent-run-${nanoid()}`,
      receivedAt,
      principal: req.tenantId == null ? req.user : { ...req.user, tenantId: req.tenantId },
      payload: validation.request,
    });
  } catch (error) {
    if (error instanceof AgentRunEnvelopeError) {
      return sendResponsesErrorResponse(res, 400, error.message, 'invalid_request');
    }
    throw error;
  }

  const usedMCPRequestAuthorizationServers = new Set();
  req.mcpRequestAuthorizations = mcpRequestAuthorizations;
  req.usedMCPRequestAuthorizationServers = usedMCPRequestAuthorizationServers;
  const ports = remoteAgentPorts.responses(envelope, { req, res });
  const checkMCPLoad = ports.services.checkMCPLoad;
  ports.services.checkMCPLoad = () => {
    assertMCPRequestAuthorizationsUsed(
      mcpRequestAuthorizations,
      usedMCPRequestAuthorizationServers,
    );
    return checkMCPLoad();
  };
  return executor.responses(envelope, ports);
};

/** GET /v1/responses/models */
const { listResponseModels: listModels } = createAgentModelHandlers({
  findAccessibleResources,
  getAgent: remoteAgentPorts.deps.getAgent,
  getAgentModelSummaries: db.getAgentModelSummaries,
});

/**
 * Get Response - GET /v1/responses/:id
 *
 * Retrieves a stored response by its ID.
 * The response ID maps to a conversationId in LibreChat's storage.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
const getResponse = createStoredForegroundResponseReader({
  getMessage: db.getMessage,
  getMessages: db.getMessages,
  findKeyAnswer: db.findKeyAnswer,
  getConvo: db.getConvo,
  logger,
});

module.exports = {
  createResponse: withResponsePersistenceErrors(createResponse),
  getResponse,
  listModels,
};
