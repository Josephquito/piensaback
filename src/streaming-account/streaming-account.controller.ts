import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { UserToday } from '../common/decorators/user-date.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../common/guards/permissions.guard';
import { CompanyScopeGuard } from '../common/guards/company-scope.guard';
import { RequirePermissions } from '../common/decorators/require-permissions.decorator';
import { StreamingAccountsService } from './streaming-accounts.service';
import { StreamingAccountUpdateService } from './streaming-account-update.service';
import { StreamingAccountProfilesService } from './streaming-account-profiles.service';
import { StreamingAccountRenewalService } from './streaming-account-renewal.service';
import { StreamingAccountReplacementService } from './streaming-account-replacement.service';
import { StreamingAccountCostCorrectionService } from './streaming-account-cost-correction.service';
import { StreamingAccountDeletionService } from './streaming-account-deletion.service';
import { StreamingSaleRefundService } from '../streaming-sales/streaming-sale-refund.service';
import { CreateStreamingAccountDto } from './dto/create-streaming-account.dto';
import { AccountQueryDto } from './dto/account-query.dto';
import { GraveyardQueryDto } from './dto/graveyard-query.dto';
import { StreamingAccountGraveyardService } from './streaming-account-graveyard.service';
import { UpdateStreamingAccountDto } from './dto/update-streaming-account.dto';
import { RenewAccountDto } from './dto/renew-account.dto';
import { CorrectRenewalDto } from './dto/correct-renewal.dto';
import { ReplaceCredentialsDto } from './dto/replace-credentials.dto';
import { CorrectCostDto } from './dto/correct-cost.dto';
import type { RequestWithUser } from '../common/types/request-with-user.type';
import { StreamingAccountSchedulerService } from './streaming-account-scheduler.service';
import { StreamingSaleTransferService } from '../streaming-sales/streaming-sale-transfer.service';
import { TransferProfileDto } from '../streaming-sales/dto/transfer-profile.dto';

@Controller('streaming-accounts')
@UseGuards(JwtAuthGuard, PermissionsGuard, CompanyScopeGuard)
export class StreamingAccountsController {
  constructor(
    private readonly service: StreamingAccountsService,
    private readonly updateService: StreamingAccountUpdateService,
    private readonly profilesService: StreamingAccountProfilesService,
    private readonly renewalService: StreamingAccountRenewalService,
    private readonly replacementService: StreamingAccountReplacementService,
    private readonly costCorrectionService: StreamingAccountCostCorrectionService,
    private readonly deletionService: StreamingAccountDeletionService,
    private readonly refundService: StreamingSaleRefundService,
    private readonly accountScheduler: StreamingAccountSchedulerService,
    private readonly transferService: StreamingSaleTransferService,
    private readonly graveyardService: StreamingAccountGraveyardService,
  ) {}

  // Endpoint nuevo:
  @Post('profiles/:profileId/transfer')
  @RequirePermissions('STREAMING_ACCOUNTS:UPDATE')
  transferProfile(
    @Param('profileId', ParseIntPipe) profileId: number,
    @Body() dto: TransferProfileDto,
    @Req() req: RequestWithUser,
    @UserToday() today: Date,
  ) {
    return this.transferService.transferProfile(
      profileId,
      dto,
      req.companyId!,
      today,
    );
  }

  @Get()
  @RequirePermissions('STREAMING_ACCOUNTS:READ')
  findAll(
    @Req() req: RequestWithUser,
    @Query('limit') limit?: string,
    @Query('platformId') platformId?: string, // ← agrega esto
  ) {
    return this.service.findAll(
      req.companyId!,
      limit ? Number(limit) : 1000,
      platformId ? Number(platformId) : undefined, // ← y esto
    );
  }

  /**
   * Lista PAGINADA para la tabla de cuentas: búsqueda, orden (por defecto fecha de corte ascendente),
   * filtros y alertas calculadas en el servidor. La lista completa vieja sigue en `GET /streaming-accounts`.
   */
  @Get('page')
  @RequirePermissions('STREAMING_ACCOUNTS:READ')
  findPage(
    @Query() query: AccountQueryDto,
    @Req() req: RequestWithUser,
    @UserToday() today: Date,
  ) {
    return this.service.findPage(req.companyId!, query, today);
  }

  /** Cementerio: cuentas eliminadas con filtros (plataforma, proveedor, correo, fechas). Va antes de `:id`. */
  @Get('graveyard')
  @RequirePermissions('STREAMING_ACCOUNTS:READ')
  graveyard(@Query() query: GraveyardQueryDto, @Req() req: RequestWithUser) {
    return this.graveyardService.list(req.companyId!, query);
  }

  /** Cuentas activas de una plataforma (id, email, perfiles) para elegir destino en reemplazos/transferencias. */
  @Get('targets')
  @RequirePermissions('STREAMING_ACCOUNTS:READ')
  targets(
    @Query('platformId', ParseIntPipe) platformId: number,
    @Req() req: RequestWithUser,
  ) {
    return this.service.targets(req.companyId!, platformId);
  }

  @Get('profiles/all')
  @RequirePermissions('STREAMING_ACCOUNTS:READ')
  findAllProfiles(@Req() req: RequestWithUser) {
    return this.service.findAllProfiles(req.companyId!);
  }

  @Get(':id')
  @RequirePermissions('STREAMING_ACCOUNTS:READ')
  findOne(@Param('id', ParseIntPipe) id: number, @Req() req: RequestWithUser) {
    return this.service.findOne(id, req.companyId!);
  }

  /** Historial de veces que esta cuenta eliminada se volvió a comprar (antes/después de cada reactivación). */
  @Get(':id/reactivations')
  @RequirePermissions('STREAMING_ACCOUNTS:READ')
  reactivations(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestWithUser,
  ) {
    return this.service.reactivations(id, req.companyId!);
  }

  /** Compra inicial + renovaciones de la cuenta (trazabilidad), de la más reciente a la más antigua. */
  @Get(':id/purchases')
  @RequirePermissions('STREAMING_ACCOUNTS:READ')
  purchases(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestWithUser,
    @UserToday() today: Date,
  ) {
    return this.renewalService.purchases(id, req.companyId!, today);
  }

  @Post()
  @RequirePermissions('STREAMING_ACCOUNTS:CREATE')
  create(
    @Body() dto: CreateStreamingAccountDto,
    @Req() req: RequestWithUser,
    @UserToday() today: Date,
  ) {
    return this.service.create(dto, req.companyId!, today, req.user.id);
  }

  @Patch(':id')
  @RequirePermissions('STREAMING_ACCOUNTS:UPDATE')
  update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateStreamingAccountDto,
    @Req() req: RequestWithUser,
    @UserToday() today: Date,
  ) {
    return this.updateService.update(id, dto, req.companyId!, today);
  }

  @Delete(':id')
  @RequirePermissions('STREAMING_ACCOUNTS:DELETE')
  remove(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestWithUser,
    @UserToday() today: Date,
  ) {
    return this.deletionService.remove(id, req.companyId!, today);
  }

  @Patch(':id/renewals/:renewalId')
  @RequirePermissions('STREAMING_ACCOUNTS:UPDATE')
  correctRenewal(
    @Param('id', ParseIntPipe) id: number,
    @Param('renewalId', ParseIntPipe) renewalId: number,
    @Body() dto: CorrectRenewalDto,
    @Req() req: RequestWithUser,
    @UserToday() today: Date,
  ) {
    return this.renewalService.correct(
      id,
      renewalId,
      dto,
      req.companyId!,
      today,
    );
  }

  @Delete(':id/renewals/:renewalId')
  @RequirePermissions('STREAMING_ACCOUNTS:UPDATE')
  undoRenewal(
    @Param('id', ParseIntPipe) id: number,
    @Param('renewalId', ParseIntPipe) renewalId: number,
    @Req() req: RequestWithUser,
    @UserToday() today: Date,
  ) {
    return this.renewalService.undo(id, renewalId, req.companyId!, today);
  }

  @Post(':id/renew')
  @RequirePermissions('STREAMING_ACCOUNTS:UPDATE')
  renew(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RenewAccountDto,
    @Req() req: RequestWithUser,
    @UserToday() today: Date,
  ) {
    return this.renewalService.renew(
      id,
      dto,
      req.companyId!,
      today,
      req.user?.id,
    );
  }

  @Post(':id/correct-cost')
  @RequirePermissions('STREAMING_ACCOUNTS:UPDATE')
  correctCost(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CorrectCostDto,
    @Req() req: RequestWithUser,
  ) {
    return this.costCorrectionService.correctCost(id, dto, req.companyId!);
  }

  @Post(':id/replace/credentials')
  @RequirePermissions('STREAMING_ACCOUNTS:UPDATE')
  replaceCredentials(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ReplaceCredentialsDto,
    @Req() req: RequestWithUser,
  ) {
    return this.replacementService.replaceCredentials(
      id,
      dto,
      req.companyId!,
      req.user.id,
    );
  }

  @Get(':id/credential-changes')
  @RequirePermissions('STREAMING_ACCOUNTS:READ')
  credentialChanges(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestWithUser,
  ) {
    return this.replacementService.credentialChanges(id, req.companyId!);
  }

  @Post(':id/add-profile')
  @RequirePermissions('STREAMING_ACCOUNTS:UPDATE')
  addProfile(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestWithUser,
    @UserToday() today: Date,
  ) {
    return this.profilesService.addProfile(id, req.companyId!, today);
  }

  @Post(':id/remove-profile')
  @RequirePermissions('STREAMING_ACCOUNTS:UPDATE')
  removeProfile(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestWithUser,
    @UserToday() today: Date,
  ) {
    return this.profilesService.removeProfile(id, req.companyId!, today);
  }

  @Post(':id/inactivate')
  @RequirePermissions('STREAMING_ACCOUNTS:UPDATE')
  inactivate(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestWithUser,
    @UserToday() today: Date,
  ) {
    return this.profilesService.inactivate(id, req.companyId!, today);
  }

  @Post(':id/reactivate')
  @RequirePermissions('STREAMING_ACCOUNTS:UPDATE')
  reactivate(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestWithUser,
    @UserToday() today: Date,
  ) {
    return this.profilesService.reactivate(id, req.companyId!, today);
  }

  @Post(':id/empty-all')
  @RequirePermissions('STREAMING_SALES:UPDATE')
  emptyAll(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: RequestWithUser,
    @UserToday() today: Date,
  ) {
    return this.refundService.emptyAll(id, req.companyId!, today);
  }

  @Patch('profiles/:profileId/label')
  @RequirePermissions('STREAMING_ACCOUNTS:UPDATE')
  assignLabel(
    @Param('profileId', ParseIntPipe) profileId: number,
    @Body() body: { labelId: number | null },
    @Req() req: RequestWithUser,
  ) {
    return this.profilesService.assignLabel(
      profileId,
      body.labelId,
      req.companyId!,
    );
  }
}
