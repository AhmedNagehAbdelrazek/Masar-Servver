import { Request, Response } from 'express';
import { catchAsync } from '../utils/catchAsync';
import { successResponse } from '../utils/httpResponse';
import * as adminManagerService from '../Services/adminManagerService';
import * as auditService from '../Services/auditService';

type AuthRequest = Request & { user?: { id: string; role: string } };

const getMatrix = catchAsync(async (_req: Request, res: Response): Promise<void> => {
  const matrix = await (adminManagerService as unknown as { getMatrix: () => unknown }).getMatrix();
  successResponse(res, matrix);
});

const listManagers = catchAsync(async (req: Request, res: Response): Promise<void> => {
  const authReq = req as AuthRequest;
  const result = await (adminManagerService as unknown as {
    listManagers: (actorId: string, query: unknown) => Promise<unknown>;
  }).listManagers(String(authReq.user?.id), req.query);
  successResponse(res, result);
});

const createManager = catchAsync(async (req: Request, res: Response): Promise<void> => {
  const authReq = req as AuthRequest;
  const result = await (adminManagerService as unknown as {
    createManager: (actorId: string, body: unknown) => Promise<{ manager: { id: string } }>;
  }).createManager(String(authReq.user?.id), req.body);
  (auditService as unknown as { markResource: (res: Response, r: unknown) => void }).markResource(res, { type: 'user', id: result.manager.id });
  successResponse(res, result, 201);
});

const updateManager = catchAsync(async (req: Request, res: Response): Promise<void> => {
  const authReq = req as AuthRequest;
  const { user_id } = req.params as { user_id: string };
  const result = await (adminManagerService as unknown as {
    updateManager: (actorId: string, userId: string, body: unknown) => Promise<unknown>;
  }).updateManager(String(authReq.user?.id), user_id, req.body);
  (auditService as unknown as { markResource: (res: Response, r: unknown) => void }).markResource(res, { type: 'user', id: user_id });
  successResponse(res, result);
});

const resetManagerPassword = catchAsync(async (req: Request, res: Response): Promise<void> => {
  const authReq = req as AuthRequest;
  const { user_id } = req.params as { user_id: string };
  const result = await (adminManagerService as unknown as {
    resetManagerPassword: (actorId: string, userId: string, body: unknown) => Promise<unknown>;
  }).resetManagerPassword(String(authReq.user?.id), user_id, req.body);
  successResponse(res, result);
});

const deleteManager = catchAsync(async (req: Request, res: Response): Promise<void> => {
  const authReq = req as AuthRequest;
  const { user_id } = req.params as { user_id: string };
  const result = await (adminManagerService as unknown as {
    deleteManager: (actorId: string, userId: string, body: unknown) => Promise<unknown>;
  }).deleteManager(String(authReq.user?.id), user_id, req.body);
  successResponse(res, result);
});

export { getMatrix, listManagers, createManager, updateManager, resetManagerPassword, deleteManager };
export default { getMatrix, listManagers, createManager, updateManager, resetManagerPassword, deleteManager };
