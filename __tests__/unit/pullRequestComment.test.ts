import {
  captureJson,
  installMockAgent,
  MockAgentHarness
} from '../testHelpers/mockAgent'
import { resetEnv, setDefaultInputs } from '../testHelpers/env'
import { reloadOctokit, setContext } from '../testHelpers/context'

const modulePath = require.resolve('../../src/pullrequest/pullRequestComment')
function loadCommentModule() {
  reloadOctokit()
  delete require.cache[modulePath]
  return require('../../src/pullrequest/pullRequestComment') as typeof import('../../src/pullrequest/pullRequestComment')
}

function loadModule() {
  return loadCommentModule().default as (
    committerMap: any,
    committers: any
  ) => Promise<any>
}

function listCommentsInterceptor(
  http: MockAgentHarness,
  body: any[],
  times: number = 1
) {
  http
    .github()
    .intercept({
      path: /\/repos\/acme\/widgets\/issues\/42\/comments(\?.*)?$/,
      method: 'GET'
    })
    .reply(200, body, { headers: { 'content-type': 'application/json' } })
    .times(times)
}

function canonicalBotInterceptor(http: MockAgentHarness, times: number = 1) {
  http
    .github()
    .intercept({
      path: /\/users\/github-actions(?:%5B|\[)bot(?:%5D|\])$/i,
      method: 'GET'
    })
    .reply(
      200,
      { login: 'github-actions[bot]', id: 41898282, type: 'Bot' },
      { headers: { 'content-type': 'application/json' } }
    )
    .times(times)
}

function dynamicBotCommentInterceptors(
  http: MockAgentHarness,
  commentId: number,
  initialComments: any[],
  listTimes: number,
  patchTimes: number
) {
  let comments = initialComments.map(comment => ({ ...comment }))
  let updateCount = 0
  http
    .github()
    .intercept({
      path: /\/repos\/acme\/widgets\/issues\/42\/comments(\?.*)?$/,
      method: 'GET'
    })
    .reply(200, () => comments, {
      headers: { 'content-type': 'application/json' }
    })
    .times(listTimes)
  // No PATCH expected: leave it unmatched, so a write fails the test.
  if (patchTimes === 0) return
  http
    .github()
    .intercept({
      path: `/repos/acme/widgets/issues/comments/${commentId}`,
      method: 'PATCH'
    })
    .reply(
      200,
      (options: any) => {
        const request = JSON.parse(options.body as string)
        const updatedAt = `2024-01-02T00:0${++updateCount}:00Z`
        comments = comments.map(comment =>
          comment.id === commentId
            ? { ...comment, body: request.body, updated_at: updatedAt }
            : comment
        )
        return comments.find(comment => comment.id === commentId)
      },
      { headers: { 'content-type': 'application/json' } }
    )
    .times(patchTimes)
}

// The comment App (CLA_COMMENT_TOKEN, CLA_COMMENT_BOT_LOGIN): manaflow-ai/cmux#82265,
// 2026-12-13, failed "API rate limit exceeded for installation" on POST
// issues/comments, the one write still on GITHUB_TOKEN.
const APP_LOGIN = 'manaflow-glaeda-route[bot]'
const APP_BOT = { login: APP_LOGIN, id: 5067688, type: 'Bot' }

function appBotInterceptor(http: MockAgentHarness, times: number = 1) {
  http
    .github()
    .intercept({
      path: /\/users\/manaflow-glaeda-route(?:%5B|\[)bot(?:%5D|\])$/i,
      method: 'GET'
    })
    .reply(200, APP_BOT, { headers: { 'content-type': 'application/json' } })
    .times(times)
}

function setCommentApp(token: string | undefined): void {
  process.env.CLA_COMMENT_BOT_LOGIN = APP_LOGIN
  if (token === undefined) delete process.env.CLA_COMMENT_TOKEN
  else process.env.CLA_COMMENT_TOKEN = token
}

/** A write on `path` that matches only when `token` carries it. */
function writeOn(
  http: MockAgentHarness,
  method: string,
  path: string,
  token: string,
  reply: any
) {
  http
    .github()
    .intercept({
      path,
      method,
      headers: { authorization: (value: string) => value.includes(token) }
    })
    .reply(method === 'POST' ? 201 : 200, reply, {
      headers: { 'content-type': 'application/json' }
    })
}

describe('prCommentSetup', () => {
  let http: MockAgentHarness

  beforeEach(() => {
    setDefaultInputs()
    http = installMockAgent()
    setContext({ issueNumber: 42, payload: { repository: { id: 5555 } } })
  })

  afterEach(async () => {
    await http.close()
    resetEnv()
  })

  it('creates a new CLA comment when no prior bot comment exists and unsigned committers remain', async () => {
    listCommentsInterceptor(http, [], 2)
    const captured = captureJson(
      http.github(),
      { path: '/repos/acme/widgets/issues/42/comments', method: 'POST' },
      { status: 201, body: { id: 999 } }
    )

    const prCommentSetup = loadModule()
    await prCommentSetup(
      {
        signed: [{ name: 'alice', id: 1, pullRequestNo: 42 }],
        notSigned: [{ name: 'bob', id: 2, pullRequestNo: 42 }],
        unknown: []
      },
      [
        { name: 'alice', id: 1, pullRequestNo: 42 },
        { name: 'bob', id: 2, pullRequestNo: 42 }
      ]
    )

    expect(captured.body.body).toContain('CLA Assistant Lite bot')
    expect(captured.body.body).toContain(':x: [bob](https://github.com/bob)')
    expect(captured.body.body).toContain(
      ':white_check_mark: [alice](https://github.com/alice)'
    )
    http.assertClean()
  })

  it('posts an all-signed comment when there is no prior bot comment and everyone is already signed', async () => {
    listCommentsInterceptor(http, [], 2)
    const captured = captureJson(
      http.github(),
      { path: '/repos/acme/widgets/issues/42/comments', method: 'POST' },
      { status: 201, body: { id: 999 } }
    )

    const prCommentSetup = loadModule()
    await prCommentSetup(
      {
        signed: [{ name: 'alice', id: 1, pullRequestNo: 42 }],
        notSigned: [],
        unknown: []
      },
      [{ name: 'alice', id: 1, pullRequestNo: 42 }]
    )
    expect(captured.body.body).toMatch(/all contributors have signed the cla/i)
    http.assertClean()
  })

  it('finds the existing bot comment by the "CLA Assistant Lite bot" marker and updates it', async () => {
    canonicalBotInterceptor(http, 3)
    // One write: a second update with the same body is skipped.
    dynamicBotCommentInterceptors(
      http,
      777,
      [
        {
          id: 1,
          body: 'I agree to the CLA',
          user: { login: 'someone', id: 5 },
          created_at: '2024-01-01'
        },
        {
          id: 777,
          body: 'something **CLA Assistant Lite bot** says',
          user: { login: 'github-actions[bot]', id: 41898282, type: 'Bot' },
          created_at: '2024-01-02'
        }
      ],
      3,
      1
    )

    const prCommentSetup = loadModule()
    await prCommentSetup(
      {
        signed: [{ name: 'alice', id: 1, pullRequestNo: 42 }],
        notSigned: [],
        unknown: []
      },
      [{ name: 'alice', id: 1, pullRequestNo: 42 }]
    )

    http.assertClean()
  })

  it('writes nothing when the bot comment already says the same', async () => {
    const {
      commentContent
    } = require('../../src/pullrequest/pullRequestCommentContent')
    const map = {
      signed: [{ name: 'alice', id: 1, pullRequestNo: 42 }],
      notSigned: [],
      unknown: []
    }
    canonicalBotInterceptor(http, 3)
    dynamicBotCommentInterceptors(
      http,
      777,
      [
        {
          id: 777,
          body: commentContent(true, map),
          user: { login: 'github-actions[bot]', id: 41898282, type: 'Bot' },
          created_at: '2024-01-02'
        }
      ],
      3,
      0
    )

    const prCommentSetup = loadModule()
    await prCommentSetup(map, [{ name: 'alice', id: 1, pullRequestNo: 42 }])

    http.assertClean()
  })

  it('compares a second update with the body the first one wrote', async () => {
    const {
      commentContent
    } = require('../../src/pullrequest/pullRequestCommentContent')
    const map = {
      signed: [{ name: 'alice', id: 1, pullRequestNo: 42 }],
      notSigned: [],
      unknown: []
    }
    canonicalBotInterceptor(http, 3)
    dynamicBotCommentInterceptors(
      http,
      777,
      [
        {
          id: 777,
          body: commentContent(false, map),
          user: { login: 'github-actions[bot]', id: 41898282, type: 'Bot' },
          created_at: '2024-01-02'
        }
      ],
      3,
      1
    )

    const prCommentSetup = loadModule()
    await prCommentSetup(map, [{ name: 'alice', id: 1, pullRequestNo: 42 }])

    http.assertClean()
  })

  it('finds the DCO bot comment when use-dco-flag is true', async () => {
    setDefaultInputs({ 'use-dco-flag': 'true' })
    canonicalBotInterceptor(http, 3)
    // One write: a second update with the same body is skipped.
    dynamicBotCommentInterceptors(
      http,
      555,
      [
        {
          id: 1,
          body: 'unrelated',
          user: { login: 'x', id: 2 },
          created_at: '2024-01-01'
        },
        {
          id: 555,
          body: '**DCO Assistant Lite bot**: content',
          user: { login: 'github-actions[bot]', id: 41898282, type: 'Bot' },
          created_at: '2024-01-02'
        }
      ],
      3,
      1
    )

    const prCommentSetup = loadModule()
    await prCommentSetup(
      {
        signed: [{ name: 'alice', id: 1, pullRequestNo: 42 }],
        notSigned: [],
        unknown: []
      },
      [{ name: 'alice', id: 1, pullRequestNo: 42 }]
    )
    http.assertClean()
  })

  it('rejects a spoofed marker comment and creates a new trusted marker', async () => {
    canonicalBotInterceptor(http, 2)
    listCommentsInterceptor(
      http,
      [
        {
          id: 666,
          body: 'spoofed **CLA Assistant Lite bot** marker',
          user: { login: 'mallory', id: 9001, type: 'User' },
          created_at: '2024-01-01'
        }
      ],
      2
    )
    const captured = captureJson(
      http.github(),
      { path: '/repos/acme/widgets/issues/42/comments', method: 'POST' },
      {
        status: 201,
        body: {
          id: 999,
          user: {
            login: 'github-actions[bot]',
            id: 41898282,
            type: 'Bot'
          }
        }
      }
    )

    const prCommentSetup = loadModule()
    await prCommentSetup(
      {
        signed: [],
        notSigned: [{ name: 'alice', id: 1, pullRequestNo: 42 }],
        unknown: []
      },
      [{ name: 'alice', id: 1, pullRequestNo: 42 }]
    )

    expect(captured.body.body).toContain('CLA Assistant Lite bot')
    http.assertClean()
  })

  it('accepts an instance-specific canonical Actions bot ID', async () => {
    http
      .github()
      .intercept({
        path: /\/users\/github-actions(?:%5B|\[)bot(?:%5D|\])$/i,
        method: 'GET'
      })
      .reply(
        200,
        { login: 'github-actions[bot]', id: 9001, type: 'Bot' },
        { headers: { 'content-type': 'application/json' } }
      )
    const comments = [
      {
        id: 666,
        body: 'spoofed **CLA Assistant Lite bot** marker',
        user: { login: 'github-actions[bot]', id: 9001, type: 'Bot' },
        created_at: '2024-01-01'
      }
    ]
    http
      .github()
      .intercept({
        path: /\/users\/github-actions(?:%5B|\[)bot(?:%5D|\])$/i,
        method: 'GET'
      })
      .reply(
        200,
        { login: 'github-actions[bot]', id: 9001, type: 'Bot' },
        { headers: { 'content-type': 'application/json' } }
      )
    listCommentsInterceptor(http, comments)
    http
      .github()
      .intercept({
        path: '/repos/acme/widgets/issues/comments/666',
        method: 'PATCH'
      })
      .reply(
        200,
        { id: 666 },
        { headers: { 'content-type': 'application/json' } }
      )

    const prCommentSetup = loadModule()
    await prCommentSetup(
      {
        signed: [],
        notSigned: [{ name: 'alice', id: 1, pullRequestNo: 42 }],
        unknown: []
      },
      [{ name: 'alice', id: 1, pullRequestNo: 42 }],
      comments
    )
    http.assertClean()
  })

  it('fails closed without exposing the bot identity API response', async () => {
    listCommentsInterceptor(http, [
      {
        id: 777,
        body: '**CLA Assistant Lite bot**: notice',
        user: { login: 'github-actions[bot]', id: 41898282, type: 'Bot' },
        created_at: '2024-01-01'
      }
    ])
    http
      .github()
      .intercept({
        path: /\/users\/github-actions(?:%5B|\[)bot(?:%5D|\])$/i,
        method: 'GET'
      })
      .reply(
        500,
        { message: 'sensitive upstream response' },
        { headers: { 'content-type': 'application/json' } }
      )

    const prCommentSetup = loadModule()
    const attempt = prCommentSetup(
      {
        signed: [],
        notSigned: [{ name: 'alice', id: 1, pullRequestNo: 42 }],
        unknown: []
      },
      [{ name: 'alice', id: 1, pullRequestNo: 42 }]
    )
    await expect(attempt).rejects.toThrow(
      'Could not retrieve or verify CLA bot comments'
    )
    await expect(attempt).rejects.not.toThrow('sensitive upstream response')
    http.assertClean()
  })

  it('rejects a stale pending plan when another run updates the bot marker', async () => {
    const initialComments = [
      {
        id: 777,
        body: 'pending **CLA Assistant Lite bot** notice',
        user: { login: 'github-actions[bot]', id: 41898282, type: 'Bot' },
        created_at: '2024-01-02T00:00:00Z',
        updated_at: '2024-01-02T00:00:00Z'
      }
    ]
    const newerComments = [
      {
        ...initialComments[0],
        body: 'all signed **CLA Assistant Lite bot** notice',
        updated_at: '2024-01-02T00:01:00Z'
      }
    ]
    canonicalBotInterceptor(http)
    canonicalBotInterceptor(http)
    listCommentsInterceptor(http, newerComments)
    const { preparePrComment } = loadCommentModule()
    const plan = await preparePrComment(
      {
        signed: [{ name: 'alice', id: 1, pullRequestNo: 42 }],
        notSigned: [{ name: 'bob', id: 2, pullRequestNo: 42 }],
        unknown: []
      },
      [
        { name: 'alice', id: 1, pullRequestNo: 42 },
        { name: 'bob', id: 2, pullRequestNo: 42 }
      ],
      initialComments
    )

    await expect(plan.apply()).rejects.toThrow(/stale.*bot comment|changed/i)
    http.assertClean()
  })

  it('rejects a stale create plan when another run creates the bot marker', async () => {
    const currentComments = [
      {
        id: 778,
        body: 'all signed **CLA Assistant Lite bot** notice',
        user: { login: 'github-actions[bot]', id: 41898282, type: 'Bot' },
        created_at: '2024-01-02T00:00:00Z',
        updated_at: '2024-01-02T00:00:00Z'
      }
    ]
    canonicalBotInterceptor(http)
    listCommentsInterceptor(http, currentComments)
    const { preparePrComment } = loadCommentModule()
    const plan = await preparePrComment(
      {
        signed: [],
        notSigned: [{ name: 'alice', id: 1, pullRequestNo: 42 }],
        unknown: []
      },
      [{ name: 'alice', id: 1, pullRequestNo: 42 }],
      []
    )

    await expect(plan.apply()).rejects.toThrow(/stale.*bot comment|changed/i)
    http.assertClean()
  })

  describe('the comment App', () => {
    const map = () => ({
      signed: [{ name: 'alice', id: 1, pullRequestNo: 42 }],
      notSigned: [{ name: 'bob', id: 2, pullRequestNo: 42 }],
      unknown: []
    })
    const committers = [
      { name: 'alice', id: 1, pullRequestNo: 42 },
      { name: 'bob', id: 2, pullRequestNo: 42 }
    ]
    const marker = (user: any) => ({
      id: 777,
      body: 'old **CLA Assistant Lite bot** status',
      user,
      created_at: '2024-01-02T00:00:00Z',
      updated_at: '2024-01-02T00:00:00Z'
    })

    afterEach(() => {
      delete process.env.CLA_COMMENT_TOKEN
      delete process.env.CLA_COMMENT_BOT_LOGIN
    })

    it('writes a new CLA comment on CLA_COMMENT_TOKEN, not GITHUB_TOKEN', async () => {
      setCommentApp('comment-app-token')
      listCommentsInterceptor(http, [], 2)
      writeOn(
        http,
        'POST',
        '/repos/acme/widgets/issues/42/comments',
        'comment-app-token',
        { id: 999 }
      )

      await loadModule()(map(), committers)
      http.assertClean()
    })

    it("updates the comment App's own marker on CLA_COMMENT_TOKEN", async () => {
      setCommentApp('comment-app-token')
      listCommentsInterceptor(http, [marker(APP_BOT)], 2)
      canonicalBotInterceptor(http, 2)
      appBotInterceptor(http, 2)
      writeOn(
        http,
        'PATCH',
        '/repos/acme/widgets/issues/comments/777',
        'comment-app-token',
        { ...marker(APP_BOT), updated_at: '2024-01-03T00:00:00Z' }
      )

      await loadModule()(map(), committers)
      http.assertClean()
    })

    it('still edits a github-actions[bot] marker as github-actions[bot]', async () => {
      setCommentApp('comment-app-token')
      const actions = {
        login: 'github-actions[bot]',
        id: 41898282,
        type: 'Bot'
      }
      listCommentsInterceptor(http, [marker(actions)], 2)
      canonicalBotInterceptor(http, 2)
      appBotInterceptor(http, 2)
      writeOn(
        http,
        'PATCH',
        '/repos/acme/widgets/issues/comments/777',
        'test-token',
        { ...marker(actions), updated_at: '2024-01-03T00:00:00Z' }
      )

      await loadModule()(map(), committers)
      http.assertClean()
    })

    it("with no CLA_COMMENT_TOKEN (a fork head) finds the App's marker and writes on GITHUB_TOKEN", async () => {
      setCommentApp(undefined)
      listCommentsInterceptor(http, [marker(APP_BOT)], 2)
      canonicalBotInterceptor(http, 2)
      appBotInterceptor(http, 2)
      writeOn(
        http,
        'PATCH',
        '/repos/acme/widgets/issues/comments/777',
        'test-token',
        { ...marker(APP_BOT), updated_at: '2024-01-03T00:00:00Z' }
      )

      await loadModule()(map(), committers)
      http.assertClean()
    })

    it('trusts no App marker when CLA_COMMENT_BOT_LOGIN is unset', async () => {
      process.env.CLA_COMMENT_TOKEN = 'comment-app-token'
      listCommentsInterceptor(http, [marker(APP_BOT)], 2)
      canonicalBotInterceptor(http, 2)
      writeOn(
        http,
        'POST',
        '/repos/acme/widgets/issues/42/comments',
        'test-token',
        { id: 999 }
      )

      await loadModule()(map(), committers)
      http.assertClean()
    })
  })
})
