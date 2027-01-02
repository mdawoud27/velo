import { Controller, Get, Res } from '@nestjs/common';
import { Public } from './auth/decorators';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { readFileSync } from 'fs';
import { join } from 'path';

@ApiTags('Home')
@Public()
@Controller()
export class AppController {
  private readonly indexHtml: string;

  constructor() {
    const { version } = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
      version: string;
    };

    this.indexHtml = readFileSync(join(process.cwd(), 'public', 'index.html'), 'utf8').replace(
      '{{VERSION}}',
      version,
    );
  }

  @Get()
  serveRoot(@Res() res: Response) {
    res.setHeader('Content-Type', 'text/html');
    res.send(this.indexHtml);
  }
}
