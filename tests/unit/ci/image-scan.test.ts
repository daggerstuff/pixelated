import * as fs from 'fs'
import * as path from 'path'

import { describe, it, expect } from 'vitest'
import { parse } from 'yaml'

type WorkflowStep = {
  id?: string
  name?: string
  uses?: string
  run?: string
  if?: string
  with?: Record<string, unknown>
}

type WorkflowJob = {
  outputs?: Record<string, unknown>
  steps?: WorkflowStep[]
}

type Workflow = {
  jobs?: Record<string, WorkflowJob>
}

const readWorkflow = (name: string): { raw: string; parsed: Workflow } => {
  const filePath = path.join(process.cwd(), '.github/workflows', name)
  const raw = fs.readFileSync(filePath, 'utf8')
  return { raw, parsed: parse(raw) as Workflow }
}

const buildImages = readWorkflow('build-images.yml')
const securityDeep = readWorkflow('security-deep.yml')

const findStep = (
  steps: WorkflowStep[],
  predicate: (step: WorkflowStep) => boolean,
  label: string,
): { step: WorkflowStep; index: number } => {
  const index = steps.findIndex(predicate)
  expect(index, `${label} step is present`).toBeGreaterThanOrEqual(0)
  const step = steps[index]
  if (!step) {
    throw new Error(`${label} step is missing`)
  }
  return { step, index }
}

const assertImagePipeline = (jobName: string, artifactName: string): void => {
  const job = buildImages.parsed.jobs?.[jobName]
  const steps = job?.steps ?? []

  const build = findStep(
    steps,
    (step) => step.uses?.includes('docker/build-push-action') === true,
    `${jobName} build`,
  )
  expect(build.step.with?.['load']).toBe(true)
  expect(build.step.with?.['push']).toBe(false)

  const scan = findStep(
    steps,
    (step) => step.uses?.includes('aquasecurity/trivy-action') === true,
    `${jobName} Trivy scan`,
  )
  expect(scan.step.with?.['scan-type']).toBe('image')
  expect(scan.step.with?.['severity']).toBe('CRITICAL,HIGH')
  expect(scan.step.with?.['ignore-unfixed']).toBe(true)
  expect(scan.step.with?.['exit-code']).toBe('1')
  expect(scan.step.with?.['format']).toBe('json')
  expect(String(scan.step.with?.['image-ref'])).toContain('env.REGISTRY')
  expect(String(scan.step.with?.['output'])).toMatch(/\.json$/)

  const upload = findStep(
    steps,
    (step) => step.uses?.includes('actions/upload-artifact') === true,
    `${jobName} scan artifact upload`,
  )
  expect(upload.step.with?.['name']).toBe(artifactName)
  expect(upload.step.with?.['path']).toBe(scan.step.with?.['output'])
  expect(upload.step.with?.['if-no-files-found']).toBe('error')

  const push = findStep(
    steps,
    (step) => step.run?.includes('docker push') === true,
    `${jobName} push`,
  )
  expect(push.step.run).toContain('docker push')
  expect(push.step.run).toContain('GITHUB_OUTPUT')
  expect(push.step.run).toContain('docker inspect')

  expect(build.index).toBeLessThan(scan.index)
  expect(scan.index).toBeLessThan(upload.index)
  expect(upload.index).toBeLessThan(push.index)
}

describe('Built image vulnerability scanning', () => {
  it('scans the app image before pushing it', () => {
    assertImagePipeline('build-and-push', 'container-scan-app')
    expect(
      String(
        buildImages.parsed.jobs?.['build-and-push']?.outputs?.['app_digest'],
      ),
    ).toContain('steps.push_app.outputs.digest')
  })

  it('scans each agent image before pushing it', () => {
    assertImagePipeline(
      'build-agent-images',
      'container-scan-agent-${{ matrix.agent }}',
    )
  })

  it('does not push from the build step', () => {
    expect(buildImages.raw).not.toMatch(/push:\s*true/)
  })

  it('removes base-image tag scanning from security-deep.yml', () => {
    expect(securityDeep.parsed.jobs?.['container-image-scan']).toBeUndefined()
    expect(securityDeep.raw).not.toContain('container-image-scan')
    expect(securityDeep.raw).not.toContain('image-ref:')
    expect(securityDeep.raw).not.toContain('scan-type: image')
    expect(securityDeep.raw).not.toMatch(
      /node:26-bookworm-slim|python:3\.14-slim|mcr\.microsoft\.com\/playwright|nvcr\.io\/nvidia\/pytorch|nvidia\/cuda:/,
    )
  })

  it('keeps the remaining deep scanners in security-deep.yml', () => {
    expect(Object.keys(securityDeep.parsed.jobs ?? {})).toEqual(
      expect.arrayContaining([
        'codeql-analysis',
        'trivy-checkov-scan',
        'sbom-generation',
        'dockerfile-config-scan',
      ]),
    )
    expect(securityDeep.raw).toContain('trivy-action')
    expect(securityDeep.raw).toContain('codeql-action')
    expect(securityDeep.raw).toContain('sarif')
  })
})
