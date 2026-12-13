// SPDX-License-Identifier: AGPL-3.0-only
import type { ServerResponse } from 'node:http';

import { Controller, Get, Param, Query, Res } from '@nestjs/common';

import { AppError } from '../../common/errors';
import { asWorkspaceId } from '../../db/ids';
import { CurrentPrincipal, RequireRole, SessionOnly, type Principal } from '../auth';
import { ContactDataExportService } from './contact-data-export.service';

/** Workspace owners and admins can export one contact's workspace-scoped data. */
@RequireRole('admin')
@Controller('v1/workspaces/:workspaceId/contacts')
export class ContactDataExportController {
  constructor(private readonly exporter: ContactDataExportService) {}

  @SessionOnly()
  @Get(':contactId/export')
  async exportContact(
    @CurrentPrincipal() principal: Principal,
    @Param('contactId') contactId: string,
    @Res() response: ServerResponse,
  ): Promise<void> {
    const workspaceId = principal.workspace?.id;
    if (workspaceId === undefined) throw new AppError('not_found');
    const archive = await this.exporter.exportContact(
      asWorkspaceId(workspaceId),
      principal.userId,
      contactId,
    );
    const safeId = contactId.replace(/[^A-Za-z0-9_-]/g, '');
    response.statusCode = 200;
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader(
      'Content-Disposition',
      `attachment; filename="ailoom-contact-export-${safeId || 'contact'}.json"`,
    );
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('Pragma', 'no-cache');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.end(JSON.stringify(archive, null, 2));
  }

  @SessionOnly()
  @Get(':contactId/export/attachments/:uploadId')
  async downloadAttachment(
    @CurrentPrincipal() principal: Principal,
    @Param('contactId') contactId: string,
    @Param('uploadId') uploadId: string,
    @Query('expires') expires: string | undefined,
    @Query('sig') sig: string | undefined,
    @Res() response: ServerResponse,
  ): Promise<void> {
    const workspaceId = principal.workspace?.id;
    if (workspaceId === undefined) throw new AppError('not_found');
    const file = await this.exporter.downloadAttachment(
      asWorkspaceId(workspaceId),
      principal.userId,
      contactId,
      uploadId,
      expires,
      sig,
    );
    const fallback = file.filename.replace(/[\r\n"\\]/g, '_').slice(0, 120) || 'attachment';
    response.statusCode = 200;
    response.setHeader('Content-Type', file.mimeType);
    response.setHeader(
      'Content-Disposition',
      `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
    );
    response.setHeader('Content-Length', file.sizeBytes);
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('Pragma', 'no-cache');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    file.stream.on('error', () => response.destroy());
    file.stream.pipe(response);
  }
}
