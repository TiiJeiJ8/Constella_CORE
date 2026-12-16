import { Request, Response, NextFunction } from 'express';
import { authService } from '../services/auth.service';
import { successResponse, errorResponse } from '../utils/response';
import { AUTH_ERRORS } from '../constants/errorCodes';
import logger from '../config/logger';
import { getServiceIdentity } from '../config/serviceIdentity';
import { UserModel } from '../models/user.model';

/**
 * 认证控制器
 */
export class AuthController {
    async identity(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const user = req.user && await UserModel.findById(req.user.userId);
            if (!user) {
                res.status(401).json(errorResponse('Authenticated user is unavailable', 401, AUTH_ERRORS.AUTH_USER_NOT_FOUND));
                return;
            }
            res.setHeader('Cache-Control', 'no-store');
            res.status(200).json(successResponse({ serviceId: await getServiceIdentity(), userId: user.id }, 'Identity verified'));
        } catch (error) {
            next(error);
        }
    }

    /**
     * 用户注册
     * POST /api/v1/auth/register
     */
    async register(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const { username, email, password } = req.body;

            // 参数验证
            if (typeof username !== 'string' || !username.trim() ||
                typeof email !== 'string' || !email.trim() ||
                typeof password !== 'string' || !password) {
                res.status(400).json(
                    errorResponse('Required fields are missing', 400, AUTH_ERRORS.MISSING_FIELDS)
                );
                return;
            }

            // 调用服务层
            const result = await authService.register({ username, email, password });

            res.status(200).json(successResponse(result, 'Registration successful'));
        } catch (error) {
            logger.error('Register error:', error);
            next(error);
        }
    }

    /**
     * 用户登录
     * POST /api/v1/auth/login
     */
    async login(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const { username, email, password } = req.body;
            const loginUsername = username !== undefined ? username : email;

            // 参数验证
            if (typeof loginUsername !== 'string' || !loginUsername.trim() ||
                typeof password !== 'string' || !password) {
                res.status(400).json(
                    errorResponse('Required fields are missing', 400, AUTH_ERRORS.MISSING_FIELDS)
                );
                return;
            }

            // 调用服务层
            const result = await authService.login({ username: loginUsername, password });

            res.status(200).json(successResponse(result, 'Login successful'));
        } catch (error) {
            logger.error('Login error:', error);
            next(error);
        }
    }

    /**
     * 刷新访问令牌
     * POST /api/v1/auth/refresh
     */
    async refresh(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const { refresh_token } = req.body;

            // 参数验证
            if (typeof refresh_token !== 'string' || !refresh_token) {
                res.status(400).json(
                    errorResponse('Refresh token is required', 400, AUTH_ERRORS.TOKEN_MISSING)
                );
                return;
            }

            // 调用服务层
            const result = await authService.refreshAccessToken(refresh_token);

            res.status(200).json(successResponse(result, 'Token refresh successful'));
        } catch (error) {
            logger.error('Refresh token error:', error);
            next(error);
        }
    }
}

export default new AuthController();
