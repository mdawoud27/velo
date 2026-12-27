import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from 'src/auth/decorators';
import {
  ApiDataResponse,
  ApiErrorResponses,
  ApiMessageResponse,
  ApiPaginatedDataResponse,
  ResponseMessage,
} from 'src/common/decorators';
import {
  CreateProjectDto,
  ListProjectsDto,
  ProjectDto,
  ProjectMemberDto,
  ProjectSummaryDto,
  UpdateProjectDto,
  UpdateProjectStatusDto,
} from './dtos';
import { ProjectsService } from './projects.service';
import { ProjectMemberWithUserEntity } from './entities';
import { PaginationDto } from 'src/common/dtos';
import { Cache } from 'src/cache/decorators';
import { requireParam } from 'src/cache/utils';
import { Idempotent } from 'src/idempotency/decorators';
import { ExportQueueService } from 'src/queue/services';
import { ExportJobResponseDto, JobStatusDto } from 'src/queue/dtos';
import { CacheTags } from 'src/cache/constants';

@ApiTags('Projects')
@ApiBearerAuth()
@Controller('organizations/:orgId/teams/:teamId/projects')
export class ProjectsController {
  constructor(
    private readonly projectsService: ProjectsService,
    private readonly exportQueue: ExportQueueService,
  ) {}

  @Post()
  @Idempotent(60 * 60 * 24)
  @ResponseMessage('Project created successfully.')
  @ApiOperation({ summary: 'Create a new project' })
  @ApiDataResponse(ProjectDto, 'Project created successfully.')
  @ApiErrorResponses(401, 403, 404)
  async createProject(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('teamId', ParseUUIDPipe) teamId: string,
    @Body() dto: CreateProjectDto,
    @CurrentUser('sub') actorId: string,
  ) {
    return this.projectsService.createProject(orgId, teamId, dto, actorId);
  }

  @Get()
  @Cache(30, (req) => [CacheTags.team(requireParam(req, 'teamId'))])
  @ResponseMessage('Projects listed successfully.')
  @ApiOperation({ summary: 'List all projects in a team' })
  @ApiPaginatedDataResponse(ProjectDto, 'Projects listed successfully.')
  @ApiErrorResponses(401, 403, 404)
  async listProjects(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('teamId', ParseUUIDPipe) teamId: string,
    @Query() dto: ListProjectsDto,
    @CurrentUser('sub') actorId: string,
  ) {
    return this.projectsService.listProjects(orgId, teamId, dto, actorId);
  }

  @Get(':id')
  @Cache(60, (req) => [
    CacheTags.project(requireParam(req, 'id')),
    CacheTags.team(requireParam(req, 'teamId')),
  ])
  @ResponseMessage('Project fetched successfully.')
  @ApiOperation({ summary: 'Get project details' })
  @ApiDataResponse(ProjectDto, 'Project fetched successfully.')
  @ApiErrorResponses(401, 403, 404)
  async getProject(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('teamId', ParseUUIDPipe) teamId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('sub') actorId: string,
  ) {
    return this.projectsService.getProject(id, teamId, orgId, actorId);
  }

  @Patch(':id')
  @ResponseMessage('Project updated successfully.')
  @ApiOperation({ summary: 'Update project details' })
  @ApiDataResponse(ProjectDto, 'Project updated successfully.')
  @ApiErrorResponses(401, 403, 404)
  async updateProject(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('teamId', ParseUUIDPipe) teamId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateProjectDto,
    @CurrentUser('sub') actorId: string,
  ) {
    return this.projectsService.updateProject(id, teamId, orgId, dto, actorId);
  }

  @Patch(':id/status')
  @ResponseMessage('Project status updated successfully.')
  @ApiOperation({ summary: 'Archive or reactivate a project' })
  @ApiDataResponse(ProjectDto, 'Project status updated successfully.')
  @ApiErrorResponses(401, 403, 404, 409)
  async updateProjectStatus(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('teamId', ParseUUIDPipe) teamId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateProjectStatusDto,
    @CurrentUser('sub') actorId: string,
  ) {
    return this.projectsService.updateProjectStatus(id, teamId, orgId, dto, actorId);
  }

  @Delete(':id')
  @ResponseMessage('Project deleted successfully.')
  @ApiOperation({ summary: 'Delete an archived project' })
  @ApiMessageResponse('Project deleted successfully.')
  @HttpCode(HttpStatus.OK)
  @ApiErrorResponses(401, 403, 404, 409)
  async deleteProject(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('teamId', ParseUUIDPipe) teamId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('sub') actorId: string,
  ) {
    return this.projectsService.softDeleteProject(id, teamId, orgId, actorId);
  }

  @Post(':id/members')
  @ResponseMessage('Project member added successfully.')
  @ApiOperation({ summary: 'Add a team member to the project' })
  @ApiDataResponse(ProjectMemberDto, 'Project member added successfully.')
  @ApiErrorResponses(401, 403, 404, 409)
  async addMember(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('teamId', ParseUUIDPipe) teamId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ProjectMemberDto,
    @CurrentUser('sub') actorId: string,
  ) {
    return this.projectsService.addMember(id, teamId, orgId, dto, actorId);
  }

  @Get(':id/members')
  @Cache(30, (req) => [
    CacheTags.project(requireParam(req, 'id')),
    CacheTags.team(requireParam(req, 'teamId')),
  ])
  @ResponseMessage('Project members listed successfully.')
  @ApiOperation({ summary: 'List project members' })
  @ApiPaginatedDataResponse(ProjectMemberWithUserEntity, 'Project members listed successfully.')
  @ApiErrorResponses(401, 403, 404)
  async listMembers(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('teamId', ParseUUIDPipe) teamId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() dto: PaginationDto,
    @CurrentUser('sub') actorId: string,
  ) {
    return this.projectsService.listMembers(id, teamId, orgId, dto, actorId);
  }

  @Delete(':id/members')
  @ResponseMessage('Project member removed successfully.')
  @ApiOperation({ summary: 'Remove a member from the project' })
  @ApiMessageResponse('Project member removed successfully.')
  @HttpCode(HttpStatus.OK)
  @ApiErrorResponses(401, 403, 404)
  async removeMember(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('teamId', ParseUUIDPipe) teamId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ProjectMemberDto,
    @CurrentUser('sub') actorId: string,
  ) {
    return this.projectsService.removeMember(id, teamId, orgId, dto, actorId);
  }

  @Get(':id/board')
  @Cache(30, (req) => [
    CacheTags.project(requireParam(req, 'id')),
    CacheTags.team(requireParam(req, 'teamId')),
  ])
  @ResponseMessage('Project board fetched successfully.')
  @ApiOperation({ summary: 'Get project Kanban board' })
  @ApiDataResponse(Object, 'Project board fetched successfully.')
  @ApiErrorResponses(401, 403, 404)
  async getBoard(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('teamId', ParseUUIDPipe) teamId: string,
    @Param('id', ParseUUIDPipe) projectId: string,
    @CurrentUser('sub') actorId: string,
  ) {
    return this.projectsService.getBoard(projectId, teamId, orgId, actorId);
  }

  @Get(':id/summary')
  @Cache(30, (req) => [
    CacheTags.project(requireParam(req, 'id')),
    CacheTags.team(requireParam(req, 'teamId')),
  ])
  @ResponseMessage('Project summary fetched successfully.')
  @ApiOperation({ summary: 'Get project task summary' })
  @ApiDataResponse(ProjectSummaryDto, 'Project summary fetched successfully.')
  @ApiErrorResponses(401, 403, 404)
  async getSummary(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('teamId', ParseUUIDPipe) teamId: string,
    @Param('id', ParseUUIDPipe) projectId: string,
    @CurrentUser('sub') actorId: string,
  ) {
    return this.projectsService.getSummary(projectId, teamId, orgId, actorId);
  }

  @Post(':id/export')
  @ResponseMessage('Export queued')
  @ApiOperation({ summary: 'Request a task export for a project' })
  @ApiDataResponse(ExportJobResponseDto)
  @ApiErrorResponses(401, 403, 404, 409)
  async requestExport(
    @Param('id', ParseUUIDPipe) projectId: string,
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('teamId', ParseUUIDPipe) teamId: string,
    @CurrentUser('sub') userId: string,
  ) {
    await this.projectsService.getProject(projectId, teamId, orgId, userId);
    const job = await this.exportQueue.addProjectExportJob({
      projectId,
      requesterId: userId,
      orgId,
    });
    return { jobId: job.id };
  }

  @Get(':id/export/status')
  @ResponseMessage('Export status retrieved')
  @ApiOperation({ summary: 'Poll the status of a project export job' })
  @ApiDataResponse(JobStatusDto)
  @ApiErrorResponses(401, 403, 404)
  async getExportStatus(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('teamId', ParseUUIDPipe) teamId: string,
    @Param('id', ParseUUIDPipe) projectId: string,
    @Query('jobId') jobId: string,
    @CurrentUser('sub') userId: string,
  ) {
    await this.projectsService.getProject(projectId, teamId, orgId, userId);
    return this.exportQueue.getJobStatus(jobId, projectId, userId);
  }
}
