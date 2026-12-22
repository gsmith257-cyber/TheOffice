// Plant one PR-17 executor defect at a time in a copy of the repository, and check that the test named for it fails.
// `--check` only checks that each target text appears once. Arguments, if any, run only the mutations whose names
// contain one of them.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/executor/mutations.ts [--check] [name ...]
import { execFile } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { answerCheck, caught, type Failure, failsSuite, failure, judged, wholeCopy } from "../core/mutants.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../..", import.meta.url));
const SUITES = {
	vault: ["packages/executor/vault.unit.test.ts"],
	verify: ["packages/executor/verify.unit.test.ts"],
	arm: ["packages/executor/arm.unit.test.ts"],
	route: ["packages/executor/route.unit.test.ts"],
	send: ["packages/executor/infra/send.unit.test.ts"],
	reconcile: ["packages/executor/infra/reconcile.unit.test.ts"],
	applier: ["packages/executor/infra/applier.unit.test.ts"],
	infraport: ["packages/executor/infra/apply.unit.test.ts"],
	runners: ["packages/executor/infra/runners.unit.test.ts"],
	main: ["packages/executor/main.unit.test.ts"],
	host: ["packages/executor/host.unit.test.ts"],
	maindb: ["packages/executor/main.db.test.ts"],
	entry: ["packages/executor/entry.db.test.ts"],
	executordb: ["packages/executor/executor.db.test.ts"],
	processor: ["packages/connectors/processor/processor.unit.test.ts"],
	effectsdb: ["packages/connectors/processor/effects.db.test.ts"],
	processordb: ["packages/connectors/processor/processor.db.test.ts"],
	auditdb: ["packages/audit/audit.db.test.ts"],
	auditjobdb: ["packages/audit/job.db.test.ts"],
	pilotdb: ["packages/executor/deploy/pilot.db.test.ts"],
	maildb: ["packages/connectors/m365-mail/mail.db.test.ts"],
	// L47: the mail.send path end to end, and each mail connector's check of the address the executor hands it.
	sendgriddb: ["packages/connectors/sendgrid/sendgrid.db.test.ts"],
	mailunit: ["packages/connectors/m365-mail/mail.unit.test.ts"],
	sendgridunit: ["packages/connectors/sendgrid/sendgrid.unit.test.ts"],
	projectdb: ["packages/executor/infra/project.db.test.ts"],
	deploy: ["packages/executor/deploy/deploy.unit.test.ts"],
	executor: ["packages/executor/executor.unit.test.ts"],
	manifest: ["packages/core/connector/manifest.test.ts"],
	restoredb: ["packages/audit/restore.db.test.ts"],
	thirdparty: ["packages/runner/third-party.unit.test.ts"],
	gitlab: ["packages/connectors/gitlab/gitlab.unit.test.ts"],
	contactdb: ["packages/connectors/sendgrid/contact.db.test.ts"],
	mercury: ["packages/connectors/mercury/feed.unit.test.ts"],
	transport: ["packages/connectors/gitlab/transport.unit.test.ts"],
	template: ["packages/executor/infra/template.unit.test.ts"],
	ci: ["packages/executor/deploy/ci.unit.test.ts"],
	releasedb: ["packages/executor/deploy/release.db.test.ts"],
	// L141: the ventures' image builds.
	image: ["packages/executor/deploy/image.unit.test.ts"],
	imagedb: ["packages/executor/deploy/image.db.test.ts"],
	blob: ["packages/executor/blob.unit.test.ts"],
	tar: ["packages/core/tar.unit.test.ts"],
	// L143: the web reader and the list of sites.
	web: ["packages/executor/web/web.unit.test.ts"],
	sites: ["packages/core/web/sites.test.ts"],
};
const WEB_SITES = "packages/core/web/sites.ts";
const WEB_READER = "packages/executor/web/reader.ts";
const WEB_HTTP = "packages/executor/web/get.ts";
const WEB_ROBOTS_TS = "packages/executor/web/robots.ts";
const WEB_PAGE = "packages/executor/web/page.ts";
const WEB_STORE = "packages/executor/web/store.ts";
const WEB_SQL = "packages/db/migrations/0078_web_read.sql";
const WEB_READS = "a read asks the site's robots.txt once a day, then the page, each recorded before it leaves, a second apart";
const WEB_RULES = "a site's robots.txt decides: its paths, its ai-input signal, its delay and its silence";
const WEB_HOPS = "a redirect is followed only within the task's sites, each site's rules read for itself, three times at most";
const WEB_ENDS = "what a site answers with ends the read with its reason, and a page keeps its text to a limit";
const WEB_SEARCH = "a search keeps only its named fields, as text, and asks only its own host";
const WEB_NONE = "nothing leaves, and no read is counted, for an ask outside the access, a list the company does not hold, a spent budget or an owner stop";
const WEB_ROBOTS = "robots.txt: the longest matching rule decides, allow wins a tie, and a group of our own replaces the one for all";
const WEB_PUBLIC = "only a public address is connected to, and the lookup hands on the one it checked";
const WEB_GET = "the GET sends no cookie, credential or name of ours, asks for no compression, and stops at its size limit";
const WEB_TEXT = "a page's text is what a reader sees: its <main>, with headings, list items and cells, and no script, menu or markup";
const WEB_ADDRESS = "a page's address is https on an exact host of the list, with no port, login or fragment";
const WEB_DATA = "an address or a search that carries a secret, a card number or personal data never leaves, however it is encoded";
const WEB_WORDS = "a search is one the task may run, and its words go in the source's own field beside its fixed ones";
const WEB_LIST = "a task type names only sites that serve pages and searches on the list, and every search's host is on it";
const WEB_PORT = "L143: control's /web/read keeps a research run's read, each request recorded first as the executor's own, counts it when it starts, and never changes it after";
const GITLAB_FAKE = "packages/connectors/gitlab/fake.ts";
const GITLAB_SAVED = "L40: a fake GitLab loaded from another's save keeps its projects, tokens, runners and branches, and its ids go on";
const THIRD_PARTY = "packages/runner/third-party.ts";
const RUNNERS = "packages/executor/infra/runners.ts";
const ARCHIVE_SQL = "packages/db/migrations/0079_repository_archive.sql";
const ARCHIVED = "L147: the executor removes the office's runner from a closing venture's project and archives it once the teardown reached it, once, and its minute then leaves the project alone";
const NO_ARCHIVE = "L147: a venture the office made no project for has none to archive, and one whose project GitLab no longer finds is named, not recorded";
const ASKED_ONCE = "L138: control's minute asks the executor whether a ticket's merge request reached the commit a release would ship, and sets the license exceptions its decided cases allow, and each is asked for once";
const RETIRE = "L147: only a venture's teardown archives its project and removes its runner, and it reads and changes no other project";
const HEAD_READS = "L39: the dispatch minute reads CI for each venture's default-branch head that no finished ci_result names, only while the VM runs, and never starts it";
const HEADS_CLAIMED = "L45: the dispatch minute reads the heads of the ventures whose gitlab.create_project the executor ran with effect_confirmed, and of no refused or failed one, as office_executor";
const HEADS_STOPPED = "L39: under an owner stop the dispatch minute sends no head read and still completes";
const HEADS_UNREAD = "L45: a venture whose head or CI read fails is skipped and named in the minute's unread, and the minute reads the others";
const HEADS_DONE = "r.result ->> 'trigger' = 'effect_confirmed'\n\t\t\tand not exists";
const HEAD_UNREAD = "out.unread.push({ business, reason: e instanceof Error ? e.message : String(e) });";
const IN_USE = "L45: with the company GitLab's VM deallocated, an approved gitlab.create_project and an approved library.publish each start it before their first GitLab call";
const SANDBOX_TOKEN = "L30: control's /sandbox/token port mints a project token on the venture's own project with the automation token, recorded before it is sent, and refuses another entity's business";
const NO_PROJECT = "L79: the mint for a venture with no GitLab project answers 409 no_project, and every other GitLab failure still answers 500";
const THIRD_PARTY_TEST = "the image's install fetches each pin at its commit, and the check refuses a copy at another commit or without its path (L29)";
const PILOT_ROUTES = "PR-17: the executor's port previews a CI-green commit on the venture's own app, each CI read recorded, and refuses a venture with no Container Apps connector";
const GITLAB_WORK = "L138: control's minute asks the executor whether a ticket's merge request reached the commit a release would ship, and sets the license exceptions its decided cases allow, and each is asked for once";
// L140: the merge of a fix QA approved.
const MERGED = "L140: an approved fix is merged at the commit QA reviewed once its CI is green, and the commit the merge made is recorded";
const MOVED_ON = "L140: a branch that moved on after its review is never merged, whether the read or GitLab's own check of the commit finds it";
const GREEN_ONLY = "L140: a fix merges only with green CI on the company's template: a pipeline that runs is waited for, and any other sends the fix back";
const GITLAB_REFUSES = "L140: a merge GitLab refuses goes back with GitLab's own reason, one it may still take waits, and a lost answer is no refusal";
const CI_INSTALL = "installCi first lets no one run a pipeline with variables, and stops on a GitLab that does not keep that setting";
const MERGE_CALL = "L140: a merge names the commit that was reviewed and nothing else, a venture's project alone, and GitLab refuses it from a Developer, at another head and with a conflict";
const MERGE_RECORDED = "L140: the executor, as its own role, merges the commit an approved review names once its CI is green, and records what came of it once, and a review that asks for changes, one with its outcome and another entity's merge nothing";
const WORKED = "L138: while the VM runs, the dispatch minute sets each venture's license exceptions and merges each approved fix and reads each ticket's, archives each closed venture's repository, names an item that failed and does the rest, does nothing for another entity's venture, and stops at an owner stop";
const WORK = "packages/control/delivery/gitlab-work.ts";
// L141: a venture's container image, built from the commit whose CI is green.
const IMAGE = "packages/executor/deploy/image.ts";
const BLOB = "packages/executor/blob.ts";
const TAR = "packages/core/tar.ts";
const BUILD_RECORD = "packages/executor/deploy/record.ts";
const BUILDS_SQL = "packages/db/migrations/0077_image_build.sql";
const VENTURE_IMAGE = "packages/executor/deploy/venture.Dockerfile";
const RUNNER_JOB = "packages/core/infra/runner-job.ts";
const PACKED = "a green commit is packed with the company's Dockerfile beside its folder, uploaded, scheduled and read until it is an image by digest";
const GITLAB_OFF = "while GitLab is stopped no build starts";
const FAILED_LOG = "a build that fails keeps the end of its log, with no terminal codes, and one whose log cannot be read says so";
const NO_VERDICT = "a build that Azure ends without a verdict, or loses, is tried again, and the third ends the commit as failed";
const LOST_START = "a schedule whose answer is lost is one build, given up after ten minutes, and one Azure refuses is not held against the commit";
const BAD_SOURCE = "a source that is too large or no archive fails its commit, and a GitLab that does not answer fails nothing";
const BUILDS_STOPPED = "an owner stop starts no build, reads none, and is no failure";
const BUILD_FILE = "the ventures' Dockerfile passes the company's own image lint, uses nothing the registry's builder lacks, and runs the app as no root";
const DUE_ONCE = "a venture's newest green commit is due once, and a red, an older, a closing venture's or another entity's never";
const DUE_AGAIN = "a failed build is final, an interrupted one is due again at once and counts, and a refused one is due again after ten minutes and does not";
const BUILD_RULES = "the database takes a build only of a green commit, one at a time, each state only from the one before it, and an image only in the venture's own repository";
const KEEPS_APP = "L141: a preview changes only the first container's image and drops the start command of the one before, so the app keeps its settings, secrets, probes, size and other containers";
const PULLS = "L141: an app that cannot pull from the ventures' registry gets the pull identity beside what it has, kept from its containers, and one that can is left as it is";
const IMAGE_MINUTE = "L141: the dispatch minute reads the image builds whether the VM runs or not, after the heads' CI and before the merges, and names what failed";
const BLOB_HOST_TEST = "only an https address of Azure's blob hosts is a build's file, with no login or port in it";
const BLOB_PUT = "a source is put as one block blob with no credential, and follows no redirect";
const BLOB_TAIL = "a log's end is read, never all of a long one";
const BLOB_ERRORS = "a refused or a lost request says so without the signed query";
const TAR_BESIDE = "a file is added beside the one folder of git's own archive, and the system's tar reads every file back unchanged";
const TAR_READ = "the entries read are the files git archived, long names whole, and an archive the helper packs reads the same";
const TAR_BAD = "an archive with a file outside its folder, a damaged header, a cut-off file or no file at all is refused";
const ARCHIVE_CALL = "L141: an archive names a commit id, never a branch, and holds that commit's files in one folder";
const ARCHIVE_BYTES = "L141: a commit's archive is its own bytes, one over the limit is refused by name, and an error is GitLab's";
const IMAGE_CHECKS = "the executor's own checks before the switch: control's recheck, CI read again from GitLab, and the previewed revision and its image";
const IMAGE_CLASH = "SF2: a preview of a commit whose revision exists with another image is refused by name, with no row and no write, and the rollback goes";
const START_REFUSED = "a development executor whose own credential is tagged for production, or is a live-mode key, does not start (G-26)";
// L142: the job a venture's CI runs in.
const RUNNER_JOB_TEST = "the runner job definition runs one CI job, holds only its runner token, gives its container no identity, and grants no start right (G-77, L142)";
const LAUNCH_TESTS = "A13: an incubating venture's approved partner connector runs its launch test's call, loaded after the start, and an operating venture's or another provider's does not";
const LAUNCH_TESTS_MAIN =
	"A13: an incubating venture's approved or tested Stripe connector takes its signed webhook and an operating venture's does not, and a preview names an approved, tested or live Container Apps connector";
const PILOT_PATH = "PR-17: a venture goes from preview through QA's check and an approved deploy.release to release.deployed, with control and the executor as processes";
type Suite = keyof typeof SUITES;
// The file is a path from the repository's root. `catches` is the name of the test that must fail.
type Mutation = { name: string; file: string; from: string; to: string; suite: Suite; catches: string };
const m = (name: string, file: string, from: string, to: string, suite: Suite, catches: string): Mutation => ({ name, file, from, to, suite, catches });
const SG_CONTACT = "packages/connectors/sendgrid/contact.ts";
const MERCURY = "packages/connectors/mercury/feed.ts";
const BANK_PORT = "L121: the bank feed's port reads the checking account with the vault's feed token, records each read first, sends nothing under an owner stop, and answers no_token without one";
const BANK_LINES = "the feed answers each settled transaction once as cents, with the balance they add up to, and leaves out what has not posted";
const MASKED = "L58: a confirmation body names the new address only masked, whatever its shape";
const VAULT = "packages/executor/vault.ts";
const ARM = "packages/executor/arm.ts";
const IDENTITY = "packages/executor/identity.ts";
const ROUTE = "packages/executor/route.ts";
const SEND = "packages/executor/infra/send.ts";
const RECONCILE = "packages/executor/infra/reconcile.ts";
const MAIN = "packages/executor/main.ts";
const MAIL_APPS = "packages/executor/mail/apps.ts";
const MAIL_EFFECTS = "PR-17: with M365_TENANT the executor reads a business's mailbox's effects through Graph, its token minted from the client id and secret in its connector's vault scope, and without it Graph has no transport";
const APP_SCOPE = "L61 D: each business's app comes from its own connector's vault scope: a request goes through the app whose secret it carries, a credential no app holds sends nothing, and a connector without its app is refused while the others load and serve";
const APP_INBOUND = "L61 D: the executor subscribes to and receives each business's mail through its own app and mailbox, stored under that business's connector";
const APP_ISOLATION = "L61 D: the weekly isolation test runs once per business app, each denied every other business's mailbox, and one app that reads another's fails it";
const APP_SHARED = "L61 D: two connectors that name one app or one mailbox are both refused, and so is a mailbox that is not one address, while the others serve";
const APPLIER = "packages/executor/infra/applier.ts";
const REMOVALS = [
	"L131: a removal deletes the resource by its id, deploys nothing, and is done once Azure no longer finds it",
	"L131: a removal control's check stops, or whose template is not the plan's or does not name the resource's type, sends nothing",
	"L131: a database inside a server and a container inside a storage account are deleted by their full ids",
	"L131: reconciliation finds a removal ended once the resource is gone, running while it deletes, and not landed while it stays",
] as const;
const TEMPLATE_HASH = "L48: the executor deploys only a template that hashes to the plan's SHA-256, with exactly its parameters";
const INFRA_PORT = "packages/executor/infra/apply.ts";
const PORT_STOP = "L45: the executor's /infra/apply deploys one change with no call before its PUT, and refuses it under an owner stop with no call";
const PORT_LOOKUP = "L45: the executor's /infra/reconcile finds a change whose answer was lost by its deployment's name, and one that never landed is withdrawn past the bound";
const AZURE_FAKE = "packages/executor/infra/fake.ts";
const APPS_FAKE = "packages/executor/deploy/fake.ts";
const FAKE_APP = "L52: a succeeded app deployment through /infra/apply makes the tagged container app at the fake, once, and a failed one makes none";
const ENTRY = "packages/executor/entry.ts";
const HOST = "packages/executor/host.ts";
const STRIPE_HOOK = "PR-17: the executor's public host takes a live Stripe connector's signed webhook, stores it once, and refuses a bad signature, a stale one and another connector";
const EXECUTOR = "packages/executor/executor.ts";
const TOOL_CALLS = "packages/db/migrations/0047_tool_calls.sql";
const STRIPE = "packages/connectors/processor/stripe.ts";
const AUDIT = "packages/audit/reconcile.ts";
const EXPLAINED = "G-71: a Stripe charge is explained only when its order names a hosted checkout its own connector opened";
const SALE_E2E = "G-71: a sale through the hosted checkout is explained, and a charge made at Stripe or naming an order no checkout opened is unexplained, within one window";
const WEBHOOK = "packages/connectors/processor/webhook.ts";
const WEBHOOK_READ = "a webhook is verified before anything is read from it, and only typed fields leave it";
const SIGNATURES = "Should-fix 9: a v0 signature, a signature from the future and any v1 but a good one are refused, and every v1 is tried";
const CONNECTOR = "packages/executor/connector.ts";
const REQUEST_QUERY = "Unit: requestFor sends every fixed key, lets a call set only the keys its operation declares, and no free-form query leaves";
const LINK = "Unit: callFromLink turns a provider's next-page link into a Call, and requestFor checks it like any other";
const MANIFEST = "packages/core/connector/manifest.ts";
const RETRY = "G-16: a connector that writes needs a lookup by idempotency key, and a key that outlives the landing bound";
const DIRECTORY = "G-24: the owner's confirmation of the login lets the connector load, and a lost login or account stops the next call through it until they confirm it again";
const LIVE = "G-24: a connector with a null recovery date cannot go live";
const RESTORE = "packages/audit/restore.ts";
const RESTORE_FROZEN = "a restore whose database disagrees with an anchored segment leaves writes frozen";
const RESTORE_LOST = "a restore rebuilds the anchored events a point-in-time restore lost, row for row, and then reopens writes";
const RECORD = "packages/executor/infra/record.ts";
const TOOLS_STOP = "PR-17: the company's tools stop under an owner stop of their entity or of the portfolio, and not under a released stop or another entity's";
const MAIL_STORED = "G-25: an inbound mail's subject, body and Reply-To are stored through core's store redactor, so no token, card, address or phone lands in mail_message";
const SIGNUP_FORWARD = "A1: a venture's signup form the executor serves reaches control's signupEndpoint with its method, url and body and the key, and only a signed answer is served";
const SIGNUP_HOST = "A1: POST /signup/<business> forwards its method, url and body to the signup handle and serves its page, and no other path reaches it";
const CHECKOUT_FORWARD = "L61 B: a customer's checkout the executor serves reaches control's /checkout with its absolute url and the key, a signed 303 sends the customer to the processor's page, and the internal /checkout opens only a checkout";
const CHECKOUT_HOST = "L61 B: POST /checkout/<business> reaches the checkout handle, a 303 is served with its Location, and no other path reaches it";
const MAIL_FOOTER = "B2: a reply's footer is its business's disclosure and its entity's latest postal address from mail_footer, and with no sender or no address on file the reply is refused before the provider call";
const SENDGRID_FOOTER = "B2: a SendGrid send's sender and footer come from mail_footer, its check reads the latest sender, and with none on file no call is built";
const CHECK_AWAITED = "B2: an adapter check that refuses through a Promise, as SendGrid's does once it reads mail_footer, keeps the request from its provider.called row and the provider";
const DIRECT_CHECK_AWAITED = "B2: a check that refuses through a Promise leaves the call unrecorded and unsent";
const MAIL_STORE = "packages/connectors/m365-mail/store.ts";
const SENDGRID = "packages/connectors/sendgrid/sendgrid.ts";
const AUTHORITY = "packages/control/authority/authority.ts";
const MAIL = "packages/connectors/m365-mail/mail.ts";
const L47_BOUND = "L47 (G-25): a new message's stored action binds the contact row control chose and its address's SHA-256, which the digest covers";
const L69_SENDER = "L69: an incubating venture's approved or tested SendGrid connector, which the executor serves, sends its transactional mail, and a campaign still asks the launch gate";
const L47_CHANGED =
	"L47 (G-23): a contact change after the approval leaves the approved message bound to the approved address, and while it is pending only its confirmation leaves, to the confirmed address";
const L47_REFUSED = "L47: a contact row that no longer holds the approved address, or is gone, makes no provider call";
const L47_REPLY_REFUSED = "L47: a reply whose bound message no longer holds the approved sender, or is gone, makes no provider call";
const L51_GRANT = "L51: the executor's role reads only a contact row's business, customer, seq and address, and changes none";
const REPLY_RESULT = "Result: mail to the business's shared mailbox opens a task, and an approved reply sends with the outbound footer";
const SENDGRID_RESULT = "Result: a new message to a customer sends through SendGrid with PR-11's footer, its one-click headers and its key";
const SENDGRID_SUPPRESSED = "G-50: a new message's one-click unsubscribe link writes a suppression row, and the next send is refused before the provider call";
const PROJECT = "packages/executor/infra/project.ts";
const PROJECT_MADE = "A14: an approved gitlab.create_project makes the venture's private project and its locked runner once, keeps the runner's token, and installs the CI template with exactly the action's exceptions";
const PROJECT_EXECUTED = "A14: control's /execute port runs an approved gitlab.create_project in GITLAB_VENTURES_GROUP and keeps its runner's token, and an executor without the group runs none";
const PUBLISH = "packages/executor/library/publish.ts";
const LIBRARY_PUBLISHED = "B3: control's /library/publish port runs an approved library.publish once, its tag at the resolved commit and protected, each call recorded under the request, and refuses an action its capability did not sign";
const PUBLISH_CUT = "L49: a library.publish cut off by GitLab's 503 on its protection after its tag was made ends failed with its receipt, and a second approved request protects that tag with no second one";
const DEPLOY = "packages/executor/deploy/deploy.ts";
const VENTURE_APP = "A10: preview and release of an app tagged for another business, or untagged, are refused not_venture_app before anything else is read or written";
const PROJECT_REFUSED = "A14: a create_project for another project, with exceptions the digest does not cover, or with no token keeper sends nothing and claims nothing";
const PROJECT_CUT = "L49: a create cut off by GitLab's 503 on its runner after its project was made ends failed with its receipt, and a second approved request converges on that project with one runner";
const PROJECT_KEPT = "L49: a create cut off after its runner's token was kept makes no second runner under a new approval, and updates the CI it had installed";
const PROJECT_OUTSIDE = "L49: a project at the business's path that no earlier request asked GitLab for is never reused: the create is refused, and the request ends failed";
const PROJECT_TAKEN = "L56: a create that GitLab refused as taken by a project made outside the office leaves no claim on it: a second approval asks for the project again, is refused, and never reuses the outside project";
const PROJECT_SWAPPED = "L56: a project at the path that is not the one an earlier receipt names, made outside the office after the office's was deleted, is never reused";
const PROJECT_UNRECORDED = "L56: a project an earlier run of the business made, but whose receipt is missing, is reused under a new approval";
const CI_UPDATED = "L56: a second approval updates each CI license input in place and never deletes one, so no pipeline finds it missing";
const CI_VARIABLE_RULES = "L56: a license input is created, then updated in place with only its value, protected and masked, and never deleted";
const KEEPER = "L17: the keeper sets a venture runner's token in Key Vault under its business's scope, tagged with the environment, says whether it holds one, and never writes the token into a log or an error";
const KEEPER_MAIN = "L17: with KEY_VAULT_URL the executor keeps a new runner's token in Key Vault under its business's scope, with its managed identity, and no event or receipt holds it, and without it or any keeper a create_project is refused no_token_store";
const VAULT_ABSENT = "L67: absentOf names each reference the vault lacks or refuses in the connector's scope, holds none it cannot return, and throws a failure that is not the vault's";
const VAULT_ABSENT_ROUTE = "L67: control's /vault/absent port names each secret a connector's vault scope lacks, or holds only for another environment, and answers no value";
const RUNNER_ORPHAN = "L56: a runner a crashed run registered before its keeper stored the token is deleted before the new one, and a runner the office did not make is left alone";

const VERIFY = "packages/executor/verify.ts";
const VERIFIED = "each provider's account read is sent once, and its answer names the account and the merchant";
const SUBSCRIPTION_READ = "L82 D1 a: control's /verify/account reads the company subscription under the executor's managed identity, each read recorded first as the executor's own call, and names the account only once one is enabled";
const all: Mutation[] = [
	// L82 D1 a: the account verify reads the provider before it names an account.
	m("L82: verify answers true with no provider read", VERIFY, "answer = await src.send({ operation: ACCOUNT_READ, params: src.params, query: {}, body: null, key: null });", 'answer = { value: [{ subscriptionId: x.provider, state: "Enabled" }], id: `acct_${x.provider}`, user_id: 1 };', "verify", VERIFIED),
	m("L82: verify counts a provider's refusal as the account", VERIFY, "if (absent(e)) return { ok: false, reason: \"not_found\" };", "if (absent(e)) return { ok: true, account: { provider: x.provider, id: \"refused\" } };", "verify", "an answer that names no account, an absent account and no source are not_found, and a provider with no reader reads nothing"),
	// L82 D1 a, through the executor's main: the company subscription's read is a listed tool operation, recorded first.
	m("L82: the company subscription's read is not a listed tool operation", "packages/db/migrations/0058_subscription_unbought.sql", "insert into tool_operation (provider, operation) values ('azure', 'account.read');", "", "maindb", SUBSCRIPTION_READ),
	m("L82: the company subscription's read is sent unrecorded", MAIN, "const subscriptionRead = direct(SUBSCRIPTION, transport, { credential: armToken, stopped, record: toolCalled({ pool, entity: env.ENTITY, tool: SUBSCRIPTION.provider }) });", "const subscriptionRead = direct(SUBSCRIPTION, transport, { credential: armToken, stopped });", "maindb", SUBSCRIPTION_READ),
	m("the file vault accepts another environment's credential", VAULT, "return checked({ ref, environment: e.environment as Environment, secret: e.secret }, environment);", "return { ref, environment: e.environment as Environment, secret: e.secret };", "vault", "the file vault refuses another environment's credential and a live key in development"),
	m("Key Vault accepts another environment's credential", VAULT, "return checked({ ref, environment: environment as Environment, secret: body.value.replace(/[\\r\\n]+$/, \"\") }, o.environment);", "return { ref, environment: environment as Environment, secret: body.value };", "vault", "Key Vault refuses another environment's credential and an untagged secret"),
	m("the file vault reads another scope's secret", VAULT, "x?.connector === connector && x.ref === ref", "x?.ref === ref", "vault", "the file vault returns a scope's secret with its environment tag"),
	m("L165: a secret stored from a file keeps the file's last line break", VAULT, "body.value.replace(/[\\r\\n]+$/, \"\")", "body.value", "vault", "L165: a secret stored from a file loses the line break at the file's end and keeps those within it"),
	m("L165: GitLab's certificate is read under a name nobody stores it by", MAIN, 'export const GITLAB_CA = "gitlab-ca";', 'export const GITLAB_CA = "platform/gitlab-ca";', "main", "L165: the executor reads GitLab's certificate under the name each venture's runner job reads"),
	m("a Key Vault name makes a run of other characters one dash", "packages/core/connector/secret-name.ts", "`${scope}--${ref}`.replace(/[^0-9A-Za-z-]/g, \"-\")", "`${scope}--${ref}`.replace(/[^0-9A-Za-z-]+/g, \"-\")", "vault", "Key Vault answers a scope's secret by its name, with the identity's token"),
	m("an ARM error drops its code", ARM, 'throw new ArmError(res.status, typeof code === "string" ? code : "");', 'throw new ArmError(res.status, "");', "arm", "an ARM error answer throws its status and Resource Manager's code"),
	m("an ARM token is never sent", ARM, "{ authorization: `Bearer ${r.credential}` }", "{}", "arm", "ARM receives the request with the identity's token, and its answer comes back"),
	m("the identity's token is kept past its expiry", IDENTITY, "if (kept && o.now() < kept.until)", "if (kept)", "arm", "the managed identity's token is read with its header and client id, and kept until shortly before it expires"),
	m("the Send seam sends before the record", SEND, "await o.record?.(r, c);\n\t\treturn transport.send(r);", "const sent = transport.send(r);\n\t\tawait o.record?.(r, c);\n\t\treturn sent;", "send", "each call is recorded before it is sent, with the digest of the request that leaves"),
	m("the Send seam records under the owner stop", SEND, "\t\tif (await o.stopped()) throw new OwnerStopped(", "\t\tawait o.record?.(requestFor(m, c, \"\"), c);\n\t\tif (await o.stopped()) throw new OwnerStopped(", "send", "under an owner stop a call is neither recorded nor sent"),
	m("reconciliation withdraws a change that may still land", RECONCILE, "if (cfg.now() - a.started_at < landingMs) return", "if (false) return", "reconcile", "an ended deployment is recorded with its outcome, and one that can no longer land is withdrawn"),
	m("reconciliation records no ended deployment", RECONCILE, "const s: Settled = { call: a.call, outcome: found.outcome, receipt: found.receipt };\n\t\tawait cfg.record(s);", "const s: Settled = { call: a.call, outcome: found.outcome, receipt: found.receipt };", "reconcile", "an ended deployment is recorded with its outcome, and one that can no longer land is withdrawn"),
	m("one throwing lookup stops reconciliation", RECONCILE, "\t\t\t} catch (e) {\n\t\t\t\tthrew.push(", "\t\t\t} catch (e) {\n\t\t\t\tthrow e;\n\t\t\t\tthrew.push(", "reconcile", "one attempt whose lookup throws stops none after it, and the run reports it"),
	m("the internal port answers without its key", MAIN, 'if (!same(req.headers.authorization ?? "", `Bearer ${key}`)) return void res.writeHead(401).end();', "", "main", "the internal port answers only a request that carries its key"),
	m("control's client accepts an answer without the key", MAIN, 'if (!same(r.headers.get(MAC_HEADER) ?? "", macOf(k, path, text)))', "if (false)", "main", "control's client refuses an answer that the key did not sign"),
	m("the forward to control serves an answer control did not sign", MAIN, 'if (!same(r.headers.get(MAC_HEADER) ?? "", macOf(key, path, text))) throw new Error(`control\'s answer to ${path} does not carry the key`);', "", "maindb", "PR-17: a confirmation or unsubscribe link the executor serves reaches control's port with the key and returns control's page, and an answer control did not sign is refused"),
	m("the confirmation route stays closed with control's address", MAIN, 'handle: env.CONTROL_URL ? controlForward(env.CONTROL_URL, internalKey, "/confirm", fetchFn) : unavailable', "handle: unavailable", "maindb", "PR-17: a confirmation or unsubscribe link the executor serves reaches control's port with the key and returns control's page, and an answer control did not sign is refused"),
	m("the main leaves the Graph host on the plain transport", MAIN, '"graph.microsoft.com": mail.transport({ tenant: env.M365_TENANT, now, fetchFn })', '"graph.microsoft.com": publicRead(fetchFn)', "maindb", MAIL_EFFECTS),
	// L61 D: one app, mailbox and isolation run per business, from its own connector's vault scope.
	m("one connector's missing secret stops the start", EXECUTOR, "if (e instanceof VaultMissing) return e;", "", "maindb", APP_SCOPE),
	m("a secret tagged for another environment refuses only its connector", VAULT, "if (problem) throw new VaultRefused(c.ref, problem);", "if (problem) throw new VaultMissing(c.ref, problem);", "maindb", "a live connector whose credential is tagged for another environment stops the start (G-26)"),
	m("Key Vault's refused token reads as a missing secret", VAULT, "r.status === 404 ? VaultMissing : VaultRefused", "r.status >= 400 ? VaultMissing : VaultRefused", "vault", "Key Vault answers a scope's secret by its name, with the identity's token"),
	m("the file vault's absent secret stops the start", VAULT, "throw new VaultMissing(ref, `${ref} is not in ${connector}'s scope`)", "throw new VaultRefused(ref, `${ref} is not in ${connector}'s scope`)", "maindb", APP_SCOPE),
	m("the effects read hands the feed no connector", EXECUTOR, "feed.window(since, until, id)", "feed.window(since, until, undefined as never)", "maindb", MAIL_EFFECTS),
	m("a mail request goes through the first business's app", MAIL_APPS, "const app = held.find((a) => a.secret === secret);", "const app = held[0];", "maindb", APP_SCOPE),
	m("a credential no app holds goes through the first business's app", MAIL_APPS, "?? (await load(), of(r.credential));", '?? (await load(), of(r.credential)) ?? of(held[0]?.secret ?? "");', "maindb", APP_SCOPE),
	m("a connector's missing mail reference stops every business's mail", MAIL_APPS, "if (!(e instanceof VaultMissing)) throw e;", "if (e instanceof Error) throw e;", "maindb", APP_SCOPE),
	m("every connector's feed reads the first business's mailbox", MAIL_APPS, "held.find((a) => a.connector === connector)?.mailbox ?? null", "held[0]?.mailbox ?? null", "maindb", APP_SCOPE),
	m("two connectors with one mailbox both load", MAIL_APPS, '...shared(a, "mailbox").map((b) => `its mailbox is also ${b}\'s`),', "", "maindb", APP_SHARED),
	m("two connectors with one app both load", MAIL_APPS, '...shared(a, "clientId").map((b) => `its app is also ${b}\'s`),', "", "maindb", APP_SHARED),
	m("a mailbox that is not one address loads", MAIL_APPS, "if (box && !ADDRESS.test(mailbox))", "if (false)", "maindb", APP_SHARED),
	m("the inbound subscribes only the first business's mailbox", ENTRY, "return (await cfg.mailboxes()).map(", "return (await cfg.mailboxes()).slice(0, 1).map(", "maindb", APP_INBOUND),
	m("the isolation test denies an app no other business's mailbox", MAIL_APPS, "[...o.apps.filter((b) => b.connector !== app.connector).map((b) => b.mailbox), ...o.deny]", "[...o.deny]", "maindb", APP_ISOLATION),
	m("the isolation test runs the first business's app only", MAIL_APPS, "for (const app of o.apps) {", "for (const app of o.apps.slice(0, 1)) {", "maindb", APP_ISOLATION),
	m("the isolation test reads every mailbox with the first business's app", MAIL_APPS, "const appToken = await clientToken(o.fetchFn, o.tenant, app.clientId, app.secret);", "const appToken = await clientToken(o.fetchFn, o.tenant, o.apps[0]!.clientId, o.apps[0]!.secret);", "maindb", APP_ISOLATION),
	m("the isolation test answers the first app's code", MAIL_APPS, "const code = worst(apps.map((a) => a.code));", "const code = apps[0]?.code ?? 0;", "maindb", APP_ISOLATION),
	m("the runner poll reads no ventures", MAIN, "ventures: venturesOf({ pool, entity: env.ENTITY, vm: env.GITLAB_VM, gitlab: glSend })", "ventures: () => []", "maindb", "PR-17: the runner poll reads its ventures from the database: a business with a live runner connector is polled, and one without is not"),
	m("the runner poll reads a runner connector that is not live", "packages/executor/infra/runners.ts", "c.provider = $2 and c.state = 'live' order by c.business", "c.provider = $2 order by c.business", "maindb", "PR-17: the runner poll reads its ventures from the database: a business with a live runner connector is polled, and one without is not"),
	m("a checkout opens for a venture winding down or closed", "packages/connectors/processor/receive.ts", "if (refused) throw new CheckoutRefused(refused);", "", "processordb", "G-43: a venture winding down or closed opens no checkout, refused by name before Stripe is called, and an operating one still opens"),
	m("the egress list misses a manifest host", MAIN, "manifests.flatMap((m) => m.endpoints)", "manifests.flatMap((m) => m.endpoints.slice(1))", "main", "the egress list holds every host of the live manifests, once each"),
	m("the main starts with a connector's credential of another environment", MAIN, "const started = await start({ pool, entity: env.ENTITY, environment, controlKey, adapters, vault, transport, clock }).catch(refused);", "const started = await start({ pool, entity: env.ENTITY, environment, controlKey, adapters, vault: async (c, r) => ({ ...(await vault(c, r).catch(() => ({ ref: r, secret: \"\" }))), environment }), transport, clock });", "maindb", "a live connector whose credential is tagged for another environment stops the start (G-26)"),
	m("the start skips recovery", ENTRY, "return { executor: ex, refused, recovered: await ex.recover(), failed: [] };", "return { executor: ex, refused, recovered: [], failed: [] };", "entry", "the entry's start runs recover() before any capability: a reply a crash left claimed is resolved and its draft deleted"),
	m("one throwing effects read stops the daily round", MAIN, "const r = await read(connector).catch((e: unknown) => ({ ok: false as const, reason: e instanceof Error ? e.message : String(e) }));", "const r = await read(connector);", "main", "one connector whose effects read throws is recorded as not read, and the round goes on with the rest"),
	m("a checkout row keeps only the digest of its key", EXECUTOR, "...(req.key === null ? {} : { key: req.key })", "", "executordb", "G-71: a hosted checkout's provider.called row keeps its call's key in plain, where the audit role reads it"),
	m("the migration accepts any tool name", TOOL_CALLS, "and exists (select from public.tool_operation o where o.provider = p_payload ->> 'tool' and o.operation = p_payload ->> 'operation'))", "and p_payload ? 'tool')", "maindb", "G-70: a company tool's call records its provider.called row only for a tool and operation that tool_operation lists, with no connector and no business"),
	m("a tool row with a business is accepted", TOOL_CALLS, "or not p_payload ? 'connector' and p_business is null", "or not p_payload ? 'connector'", "maindb", "G-70: a company tool's call records its provider.called row only for a tool and operation that tool_operation lists, with no connector and no business"),
	m("direct sends without recording", SEND, "\t\tawait o.record?.(r, c);\n", "", "send", "each call is recorded before it is sent, with the digest of the request that leaves"),
	m("the main's ARM sends are not recorded", MAIN, "armSend = direct(COMPUTE, transport, { credential: armToken, stopped, record: toolCalled({ pool, entity: env.ENTITY, tool: COMPUTE.provider }) });", "armSend = direct(COMPUTE, transport, { credential: armToken, stopped });", "maindb", "G-70: the executor with the company GitLab records each tool call's provider.called row before it sends it"),
	m("reconcile explains a charge by its order alone, without the checkout row", AUDIT, "where exists (\n\t\t\tselect from event p\n\t\t\twhere p.type = 'provider.called' and p.payload ->> 'connector' = w.connector and p.payload ->> 'operation' = 'checkout'\n\t\t\tand p.payload ->> 'key' = 'checkout/' || w.ord)`", "where w.ord is not null`", "auditdb", EXPLAINED),
	m("reconcile explains any charge", AUDIT, "return new Set([...sold.rows, ...r.rows].map((x) => x.k as string));", "return new Set([...sold.rows, ...r.rows].map((x) => x.k as string).concat(effects.filter((e) => e.kind === \"charge\").map(key)));", "auditdb", EXPLAINED),
	m("another connector's checkout explains a sale", AUDIT, "p.payload ->> 'connector' = w.connector and ", "", "auditdb", EXPLAINED),
	m("PR-17: the audit job lists a runner connector again", "packages/audit/job.ts", "c.state = 'live' and c.provider <> all($3)", "c.state = 'live' and $3::text[] is not null", "auditjobdb", "PR-17: reconcile leaves out a live connector whose provider has no effects feed, such as a venture's runner connector"),
	m("the Stripe feed drops the charge's order", STRIPE, ', ...(typeof order === "string" && ORDER.test(order) ? { order } : {}) }];', " }];", "processor", "G-71: the effects feed reads the window's balance transactions to the last page, as charges, refunds and payouts named by their source"),
	m("the Stripe feed asks for no expanded source", STRIPE, ', "expand[]": "data.source" }, body: null', " }, body: null", "effectsdb", SALE_E2E),
	m("the executor's effects read drops the order", EXECUTOR, "else if (t >= from && t < to) effects.push({ ...e, at: new Date(t).toISOString() });", "else if (t >= from && t < to) effects.push({ kind: e.kind, ref: e.ref, at: new Date(t).toISOString(), amount_cents: e.amount_cents });", "executordb", "G-71: the window read compares effect times as instants, whatever offset the provider writes them in, stores them in UTC, and keeps each effect's order"),
	m("an unknown host goes to some transport", ROUTE, "const t = Object.hasOwn(routes, r.host) ? routes[r.host] : undefined;", "const t = routes[r.host] ?? Object.values(routes)[0];", "route", "a host with no transport is refused before anything leaves"),
	// Stage B1: control's port as the executor calls it, and the executor's rollback and mail routes.
	m("the executor takes control's unsigned answer", MAIN, 'if (!same(r.headers.get(MAC_HEADER) ?? "", macOf(key, path, text))) throw new Error(`control\'s answer to ${path} does not carry the key`);', "", "main", "PR-17: the deployer's recheck asks control's port with the key and takes only control's signed answer"),
	m("the deployer's recheck asks control nothing", MAIN, '(await post<{ refusal: string | null }>("/releases/recheck", { action, release })).refusal', "null", "main", "PR-17: the deployer's recheck asks control's port with the key and takes only control's signed answer"),
	m("the rollback route answers without the deployer", MAIN, '"/rollback": async (b) => deployed().rollback({ business: String(b.business), release: String(b.release), check: String(b.check), at: String(b.at) }),', '"/rollback": async () => ({ revision: "" }),', "maindb", "PR-17: control's rollback, mail subscriptions and isolation ports reach the executor's deployer and Graph, and each answers only what it ran"),
	m("the mail subscriptions route keeps nothing", MAIN, "(inbound ? keepSubscriptions(inbound, String(b.at) as Instant) : Promise.resolve({ renewed: 0, created: 0 }))", "Promise.resolve({ renewed: 0, created: 0 })", "maindb", "PR-17: control's rollback, mail subscriptions and isolation ports reach the executor's deployer and Graph, and each answers only what it ran"),
	m("the isolation test reads with the scan app's token", MAIL_APPS, "const r = await isolationReport(get, { base: GRAPH, appToken, scanToken,", "const r = await isolationReport(get, { base: GRAPH, appToken: scanToken, scanToken,", "maindb", "PR-17: control's rollback, mail subscriptions and isolation ports reach the executor's deployer and Graph, and each answers only what it ran"),
	m("the scheduled effects read covers one interval, not two", MAIN, "iso(now() - 2 * RECONCILE_MS)", "iso(now() - RECONCILE_MS)", "maindb", "G-71: two scheduled effects reads a day apart, then a reconcile, list and judge a mail sent in the seconds between the two reads' last days"),
	m("PR-17: the public host mounts no Stripe webhook route", MAIN, "stripe: { path: STRIPE_PATH, handle: stripeWebhook },", "", "maindb", STRIPE_HOOK),
	m("PR-17: the public host drops Stripe's signature header", HOST, 'signature: [req.headers["stripe-signature"]].flat()[0] ?? ""', 'signature: ""', "maindb", STRIPE_HOOK),
	m("PR-17: a Stripe webhook is checked with the first Stripe connector's secret", MAIN, 'webhookSecret: (await vault(connector, "stripe-webhook-secret")).secret', 'webhookSecret: (await vault((await live()).find((c) => c.provider === "stripe")!.id, "stripe-webhook-secret")).secret', "maindb", STRIPE_HOOK),
	m("PR-17: the Stripe webhook route takes any live connector", MAIN, "where c.id = $1 and b.entity = $2 and c.provider = 'stripe'", "where c.id = $1 and b.entity = $2 and c.provider is not null", "maindb", STRIPE_HOOK),
	m("PR-17: the executor watches every entity's mail connectors", MAIL_APPS, "where b.entity = $1 and c.provider = 'm365-mail'", "where $1::text is not null and c.provider = 'm365-mail'", "maindb", APP_SCOPE),
	m("the load takes a runner connector for a provider to load", EXECUTOR, "and ${SERVES} and c.provider <> all($2) order by c.id", "and ${SERVES} and $2::text[] is not null order by c.id", "executordb", "PR-17: a venture's live runner connector is not the executor's to load, while a live connector of a provider with no adapter is still refused"),
	m("G-25: inbound mail is stored as Graph sent it", "packages/connectors/m365-mail/store.ts", "for (const m of r.messages.map(redacted))", "for (const m of r.messages)", "maildb", MAIL_STORED),
	m("G-25: an inbound mail's Reply-To is stored as Graph sent it", "packages/connectors/m365-mail/store.ts", 'const reply_to = m.reply_to.map((a) => redact(a, "store"));', "const reply_to = m.reply_to;", "maildb", MAIL_STORED),
	m("the runner job keeps the business id's prefix", RUNNER_JOB, 'business.slice(business.indexOf("_") + 1).toLowerCase()', "business.toLowerCase()", "runners", "PR-17: every business id maps to one valid Container Apps job name, the one the shipped runner template gives it (L156)"),
	// PR-17 B5: the new venture's deploy path in the running executor.
	m("a preview names a revoked Container Apps connector", MAIN, "c.state in ('approved', 'tested', 'live') order by c.id limit 1", "c.state <> 'proposed' order by c.id limit 1", "pilotdb", PILOT_ROUTES),
	// L139: library reads, the VM a session needs, and the sandbox host's app.
	m("L139: a library read leaves a stopped VM off", "packages/executor/main.ts", "inUse(\"library_files\", () => readLibrary(", "(<T,>(_: string, f: () => T) => f())(\"library_files\", () => readLibrary(", "maindb", "L139: control's read of a library version starts the deallocated VM, reads at the version's commit, and a running sandboxed session keeps the VM past its idle minutes, with none it stops"),
	m("L139: a sandboxed session does not keep the VM up", "packages/executor/main.ts", "busy: () => ci.busy() || held,", "busy: () => ci.busy(),", "maindb", "L139: control's read of a library version starts the deallocated VM, reads at the version's commit, and a running sandboxed session keeps the VM past its idle minutes, with none it stops"),
	m("L139: the VM stays up after its last sandboxed session", "packages/executor/main.ts", "held = work.sandboxed || ", "held ||= work.sandboxed || ", "maindb", "L139: control's read of a library version starts the deallocated VM, reads at the version's commit, and a running sandboxed session keeps the VM past its idle minutes, with none it stops"),
	m("L139: a library file is GitLab's answer parsed", "packages/connectors/gitlab/transport.ts", "resolve(RAW.test(r.path) ? text : json)", "resolve(json)", "transport", "L139: a library file is its own text, a JSON file's included, and never GitLab's answer parsed"),
	m("L139: a sandboxed session may sign in as the app's identity", "infra/gitlab/main.json", "\"identity\": \"[parameters('sandboxIdentityId')]\", \"lifecycle\": \"None\"", "\"identity\": \"[parameters('sandboxIdentityId')]\", \"lifecycle\": \"All\"", "template", "the sandbox host admits only the control plane's range, runs in its own subnet with no identity its code can use, and matches the host's own settings (L139)"),
	m("L139: any address may call the sandbox host", "infra/gitlab/main.json", "{ \"name\": \"https-from-runner\", \"properties\": { \"priority\": 100, \"direction\": \"Inbound\", \"access\": \"Allow\", \"protocol\": \"Tcp\", \"sourceAddressPrefix\": \"[parameters('executorAddressPrefix')]\", \"sourcePortRange\": \"*\", \"destinationAddressPrefix\": \"[variables('sandboxesPrefix')]\", \"destinationPortRanges\": [\"443\", \"31443\"] } }", "{ \"name\": \"https-from-runner\", \"properties\": { \"priority\": 100, \"direction\": \"Inbound\", \"access\": \"Allow\", \"protocol\": \"Tcp\", \"sourceAddressPrefix\": \"*\", \"sourcePortRange\": \"*\", \"destinationAddressPrefix\": \"[variables('sandboxesPrefix')]\", \"destinationPortRanges\": [\"443\", \"31443\"] } }", "template", "the sandbox host admits only the control plane's range, runs in its own subnet with no identity its code can use, and matches the host's own settings (L139)"),
	// L140: the executor merges a fix QA approved, at the commit it reviewed and with green CI.
	m("L140: a branch that moved on after its review is merged", "packages/executor/deploy/deploy.ts", "if (mr.sha !== r.commit) return refuse(\"head_moved\"", "if (false) return refuse(\"head_moved\"", "deploy", MOVED_ON),
	m("L140: a merge names the branch's head, not the reviewed commit", "packages/executor/deploy/ci.ts", "query: {}, body: { sha }, key: `${projectPath(business)}!", "query: {}, body: {}, key: `${projectPath(business)}!", "deploy", MERGED),
	m("L140: a fix with red CI is merged", "packages/executor/deploy/deploy.ts", "const ci = await ciStatus(cfg.gitlab, r.business, r.commit);\n\t\tif (!ci.green) {", "const ci = await ciStatus(cfg.gitlab, r.business, r.commit);\n\t\tif (false) {", "deploy", GREEN_ONLY),
	m("L140: a fix whose CI still runs goes back", "packages/executor/deploy/deploy.ts", "if (ci.template && ci.pipeline !== null && !(FINISHED as readonly string[]).includes(ci.status)) return { state: \"waiting\" };", "", "deploy", GREEN_ONLY),
	m("L140: a fix that edits the CI template waits forever", "packages/executor/deploy/deploy.ts", "if (ci.template && ci.pipeline !== null && !(FINISHED", "if (true || ci.pipeline !== null && !(FINISHED", "deploy", GREEN_ONLY),
	m("L140: a merge that is already in is sent again", "packages/executor/deploy/deploy.ts", "const before = await settled(await read());\n\t\tif (before) return before;", "const before = await settled(await read());\n\t\tif (before && before.state !== \"merged\") return before;", "deploy", MERGED),
	m("L140: a merge GitLab still makes is asked for again", "packages/executor/deploy/deploy.ts", "if (mr.state === \"locked\") return { state: \"waiting\" };", "", "deploy", MERGED),
	m("L140: a merge whose answer was lost is recorded as refused", "packages/executor/deploy/deploy.ts", "if (![405, 409, 422].includes(errorStatus(e) ?? 0)) throw e;", "", "deploy", GITLAB_REFUSES),
	m("L140: a merge GitLab may take in a moment goes back", "packages/executor/deploy/deploy.ts", "return SETTLING.includes(now.detailed_merge_status ?? \"\") ? { state: \"waiting\" } : refuse(", "return refuse(", "deploy", GITLAB_REFUSES),
	m("L140: a closed merge request is retried", "packages/executor/deploy/deploy.ts", "return mr.state === \"closed\" ? refuse(\"closed\", \"the merge request is closed\") : null;", "return null;", "deploy", GITLAB_REFUSES),
	m("L140: a merge's outcome is recorded twice", "packages/executor/deploy/record.ts", "on conflict (review) do nothing\", row)).rowCount) {", "on conflict (review) do nothing\", row)).rowCount && false) {", "releasedb", MERGE_RECORDED),
	m("L140: a review that asks for changes is merged", "packages/executor/deploy/record.ts", "where r.id = $2 and r.approved and not exists", "where r.id = $2 and not exists", "releasedb", MERGE_RECORDED),
	m("L140: another entity's review is merged", "packages/executor/deploy/record.ts", "b.id = r.business and b.entity = $1\n\t\t\twhere r.id = $2", "b.id = r.business and $1::text is not null\n\t\t\twhere r.id = $2", "releasedb", MERGE_RECORDED),
	m("L140: a merge with its outcome is made again", "packages/executor/deploy/record.ts", " and not exists (select from fix_review_merge m where m.review = r.id)`", "`", "releasedb", MERGE_RECORDED),
	m("L140: an approved fix leaves a stopped VM off", RUNNERS, "if ((work.merges.length || work.archives.length) &&", "if (work.archives.length &&", "runners", WORKED),
	m("L140: a VM that starts is started again each minute", RUNNERS, "&& tool.state() === \"deallocated\") start?.();", "&& tool.state() !== \"running\") start?.();", "runners", WORKED),
	m("L140: the dispatch minute merges nothing", RUNNERS, "...work.merges.map((x) => ({ business: x.business, act: () => cfg.mergeFix(x) })), ", "", "runners", WORKED),
	m("L140: a CI template goes to a project whose agents may merge", "packages/executor/deploy/ci.ts", "!maintainers(main?.merge_access_levels) || ", "", "ci", CI_INSTALL),
	m("L140: a CI template goes to a project whose agents may push to main", "packages/executor/deploy/ci.ts", "if (!maintainers(main?.push_access_levels) || ", "if (", "ci", CI_INSTALL),
	m("L140: a CI template goes to a project whose main takes a forced push", "packages/executor/deploy/ci.ts", " || main?.allow_force_push !== false) throw", ") throw", "ci", CI_INSTALL),
	m("L140: one user may merge to main past the Maintainer rule", "packages/executor/deploy/ci.ts", " && !l.user_id && !l.group_id && !l.deploy_key_id", "", "ci", CI_INSTALL),
	m("L140: a branch nobody may merge to passes as protected", "packages/executor/deploy/ci.ts", "Array.isArray(levels) && levels.length > 0 &&", "Array.isArray(levels) &&", "ci", CI_INSTALL),
	m("L140: a merge may name no commit", "packages/connectors/gitlab/gitlab.ts", "if (typeof b.sha !== \"string\" || !COMMIT.test(b.sha)) throw new Disallowed(`${PROVIDER}: a merge", "if (false) throw new Disallowed(`${PROVIDER}: a merge", "gitlab", MERGE_CALL),
	m("L140: a merge may set a later merge or a squash", "packages/connectors/gitlab/gitlab.ts", "\t\tonly(r.body, [\"sha\"], \"a merge\");\n", "", "gitlab", MERGE_CALL),
	m("L140: an approved fix waits on a VM that idle stops", MAIN, "held = work.sandboxed || work.merges.length > 0 || ", "held = work.sandboxed || ", "maindb", "L139: control's read of a library version starts the deallocated VM, reads at the version's commit, and a running sandboxed session keeps the VM past its idle minutes, with none it stops"),
	m("L138: the executor drops the fixes control asks it to read", MAIN, "fixes: (b.fixes ?? []) as FixRead[]", "fixes: [] as FixRead[]", "pilotdb", GITLAB_WORK),
	m("L138: a license setting is not recorded, so control asks for it every minute", MAIN, 'await deliveryRecord({ pool, entity: env.ENTITY })({ type: "ci.exceptions_set", business, payload: { exceptions: [...exceptions].sort(), at: iso(now()) } });', "", "pilotdb", GITLAB_WORK),
	m("L138: a ticket not in review has its merge request read", WORK, "where t.state = 'in_review' and", "where t.state <> 'closed' and", "pilotdb", GITLAB_WORK),
	m("L138: an unmerged fix is read every minute", WORK, "(f.fixed or f.read_at > $2::timestamptz - case when f.merge_commit is null then interval '10 minutes' else interval '1 hour' end)", "f.fixed", "pilotdb", GITLAB_WORK),
	m("L138: the earlier green commits are never read, so a release QA checked cannot name the fix", WORK, "(c.n = 1 or exists (select from fix_merge m where m.ticket = t.id and '!' || m.merge_request = t.pull_request and m.merge_commit is not null))", "c.n = 1", "pilotdb", GITLAB_WORK),
	m("L138: a found fix is read again each hour", WORK, "(f.fixed or f.read_at >", "(f.read_at >", "pilotdb", GITLAB_WORK),
	m("L138: a red commit is asked about", WORK, "and c.green and", "and", "pilotdb", GITLAB_WORK),
	m("L138: an exception a decided case allows never reaches the project", WORK, "if (JSON.stringify(now) !== JSON.stringify([...(given ?? [])].sort())) exceptions.push", "if (false) exceptions.push", "pilotdb", GITLAB_WORK),
	m("L138: a failed item ends the minute's work", RUNNERS, "				if (e instanceof OwnerStopped) break;\n				failed.push({ business, reason: e instanceof Error ? e.message : String(e) });", "				failed.push({ business, reason: e instanceof Error ? e.message : String(e) });\n				break;", "runners", WORKED),
	m("L138: another entity's venture is worked on", RUNNERS, "if (!(await cfg.mine(business))) throw new Error(`${business} is no venture of this entity`);", "", "runners", WORKED),
	m("the preview route previews nothing", MAIN, '"/deploy/preview": (b) => deployed().preview(', '"/deploy/preview": async (b) => ({ ok: true, revision: String(b.app) }) ?? deployed().preview(', "pilotdb", PILOT_ROUTES),
	m("a preview goes out with no connector", "packages/executor/deploy/deploy.ts", 'if (connector === null) return { ok: false, reason: "no_connector", detail: `${x.business} has no live Container Apps connector` };', "", "pilotdb", PILOT_ROUTES),
	// Control's dispatch of an approved deploy.release, run from its tick, and QA's check through decide (PR-17's path).
	m("control's tick sends no approved release", "packages/control/loop/main.ts", "releasing ??= track(releaseDue(clock.now()).then(logDispatched).catch(failed)).finally(() => (releasing = null));", "", "pilotdb", PILOT_PATH),
	m("an approved release is issued without its reservation", "packages/control/delivery/release.ts", 'if (q.state === "approved") {', 'if (q.state === "none") {', "pilotdb", PILOT_PATH),
	m("the dispatch looks for another entity's releases", "packages/control/delivery/release.ts", "where q.action ->> 'entity' = $1 and", "where q.action ->> 'entity' <> $1 and", "pilotdb", PILOT_PATH),
	m("the executor's capability never reaches it", "packages/control/delivery/release.ts", 'outcome: issued.ok ? await (q.kind === "library.publish" ? cfg.publish : cfg.execute)({ payload: issued.value.payload, signature: issued.value.signature }) :', "outcome: issued.ok ? { ok: true } :", "pilotdb", PILOT_PATH),
	m("QA's decide on a preview reaches no check", "packages/control/tools/server.ts", "const r = await delivery.checkPreview(check, db);", "const r = { ok: true as const, preview_check: \"0\", tickets: [] as string[] };", "pilotdb", PILOT_PATH),
	// PR-17 (B6): control's own entry serves QA's release check and the GM's launch plan on its /tool route.
	m("control's /tool serves no release check", "packages/control/loop/main.ts", "delivery: { checkPreview: rel.checkPreview, preview }, provisioning: prov", "provisioning: prov", "pilotdb", PILOT_PATH),
	m("control's /tool serves no launch plan", "packages/control/loop/main.ts", "delivery: { checkPreview: rel.checkPreview, preview }, provisioning: prov", "delivery: { checkPreview: rel.checkPreview, preview }", "pilotdb", PILOT_PATH),
	// PR-17 C2: the changed files no plant reached. Stripe's webhook: its signature, its replay window and what it lets in.
	m("webhook: a delivery whose signature does not match is read", WEBHOOK, '\tif (!match) return "bad_signature";\n', "", "processor", WEBHOOK_READ),
	m("webhook: the signature does not cover the body", WEBHOOK, ".update(`${t}.${body}`, \"utf8\")", '.update(String(t), "utf8")', "processor", WEBHOOK_READ),
	m("webhook: a stale delivery replays", WEBHOOK, 'return Math.abs(nowSeconds - t) > TOLERANCE_SECONDS ? "stale" : "ok";', 'return "ok";', "processor", WEBHOOK_READ),
	m("webhook: a signature from the future is taken", WEBHOOK, "Math.abs(nowSeconds - t) > TOLERANCE_SECONDS", "nowSeconds - t > TOLERANCE_SECONDS", "processor", SIGNATURES),
	m("webhook: a v0 signature is taken", WEBHOOK, 'k === "v1" && typeof v === "string"', 'typeof v === "string"', "processor", SIGNATURES),
	m("webhook: a test endpoint takes a live-mode event", WEBHOOK, 'if (e.livemode !== (environment === "production")) return { ok: false, reason: "live_mode" };', "", "processor", WEBHOOK_READ),
	m("webhook: a connected account's event is taken", WEBHOOK, 'if (e.account !== undefined) return { ok: false, reason: "malformed" };', "", "processor", "Nits: an event from a connected account is refused, and a sale in another currency is acknowledged and not stored"),
	m("webhook: a sale's order is taken in any shape", WEBHOOK, 'order: typeof order === "string" && ORDER.test(order) ? order : null', 'order: typeof order === "string" ? order : null', "processor", "G-71: a webhook sale keeps its order only in the shape a hosted checkout writes it, and any other order reads as none"),
	// The one way a request is built and checked before it leaves (G-57), and a provider's next-page link.
	m("connector: the guard lets a send-money route leave", CONNECTOR, "if (sendsMoney(r.method, r.path)) throw new Disallowed(", "if (false) throw new Disallowed(", "executor", "G-57: a send-money word inside a segment is a send-money route on any connector"),
	m("connector: the guard lets a dot segment leave", CONNECTOR, "if (movesRoute(r.path)) throw new Disallowed(", "if (false) throw new Disallowed(", "executor", "G-57: a placeholder value never moves a request to another route"),
	m("connector: the guard skips the bank allowlist", CONNECTOR, "if (isBank(m) && !bankAllows(r.method, r.path)) throw new Disallowed(", "if (false) throw new Disallowed(", "executor", "G-57: the bank allowlist binds every connector to an account that sends bank transfers, whatever its provider is called"),
	m("connector: a call sets a query key its operation fixes", CONNECTOR, "if (op.query[k] !== null) throw new Disallowed(", "if (op.query[k] === undefined) throw new Disallowed(", "executor", REQUEST_QUERY),
	m("connector: the guard lets a query no operation allows leave", CONNECTOR, "if (!ops.some((op) => fits(op.query, r.query))) throw new Disallowed(", "if (false) throw new Disallowed(", "executor", "Unit: guard reads only a query's own keys and string values, and tries every operation on the route"),
	m("connector: a next-page link on another host becomes a call", CONNECTOR, "if (url.host !== op.host) throw refuse(", "if (false) throw refuse(", "executor", LINK),
	m("connector: a next-page link over http becomes a call", CONNECTOR, 'if (url.protocol !== "https:") throw refuse("is not https");', "", "executor", LINK),
	m("connector: a next-page link that repeats a key becomes a call", CONNECTOR, "if (query.has(k)) throw refuse(`repeats ${k}`);", "", "executor", LINK),
	m("connector: a next-page link changes a fixed query value", CONNECTOR, 'if (typeof fixed === "string" && v !== fixed) throw refuse(', "if (false) throw refuse(", "executor", LINK),
	// The manifest's rules: what may go live (G-24), retries (G-16), disputes (G-14) and money routes (G-57).
	m("manifest: a query takes any bracketed key", MANIFEST, "if (!QUERY_KEY.test(k) && !BRACKETED_KEYS.has(k)) errors.push(", "if (!QUERY_KEY.test(k) && !/^[a-z]+\\[[a-z]*\\]$/.test(k)) errors.push(", "manifest", "a query takes Stripe's created[gte] and expand[], settable or fixed, and refuses every other bracketed key"),
	m("manifest: the bank allowlist misses a connector with the treasury's token", MANIFEST, ' || m.auth.secrets.some((ref) => ref.startsWith("treasury/"))', "", "executor", "G-57: a connector that holds the bank token gets the bank allowlist, whatever rail it declares"),
	m("manifest: the bank allowlist misses an account that sends bank transfers", MANIFEST, 'boolean => m.rail === "bank_transfer" || m.auth', "boolean => m.auth", "executor", "G-57: the bank allowlist binds every connector to an account that sends bank transfers, whatever its provider is called"),
	m("manifest: a send-money word inside a segment is missed", MANIFEST, "p.split(/[/._-]/).some((word) => SEND_MONEY_WORDS.test(word))", 'p.split("/").some((word) => SEND_MONEY_WORDS.test(word))', "executor", "G-57: a send-money word inside a segment is a send-money route on any connector"),
	m("manifest: a percent-encoded path is read as written", MANIFEST, 'while (p.includes("%")) {', "while (false) {", "executor", "G-57: a call to a send-money endpoint never leaves the executor"),
	m("manifest: a manifest may declare a send-money route", MANIFEST, "if (sendsMoney(op.method, op.path)) errors.push(", "if (false) errors.push(", "executor", "G-57: a call to a send-money endpoint never leaves the executor"),
	m("manifest: an operation off the endpoints passes", MANIFEST, "if (!m.endpoints.includes(op.host)) errors.push(", "if (false) errors.push(", "executor", "G-24: the manifest schema refuses a missing field, an unknown field and an operation off its endpoints"),
	m("manifest: a connector that writes needs no lookup", MANIFEST, 'if (writes && !(m.retry.idempotency && lookup?.effect === "read")) errors.push(', "if (false) errors.push(", "executor", RETRY),
	m("manifest: the idempotency key may expire before a request lands", MANIFEST, "if (m.retry.key_lifetime_seconds < m.retry.max_landing_seconds) errors.push(", "if (false) errors.push(", "executor", RETRY),
	m("manifest: a processor needs no dispute window", MANIFEST, 'if (m.rail === "processor_refund" && m.disputes === null) errors.push(', "if (false) errors.push(", "executor", "G-14: a processor manifest without its dispute window is refused"),
	m("L127: the executor loads a connector by its committed manifest alone", EXECUTOR, "parseManifest(recorded(adapter.manifest, said, r.business))", "parseManifest((recorded(adapter.manifest, said, r.business), adapter.manifest))", "executordb", DIRECTORY),
	m("L127: a loaded connector serves after its account is lost", EXECUTOR, "select ${SERVES} and not ${LOST} as serves", "select ${SERVES} as serves", "executordb", DIRECTORY),
	m("L127: another business's lost account stops the call", EXECUTOR, "(d.business is null or d.business = c.business)", "true", "executordb", DIRECTORY),
	m("L127: a loss the owner took back still stops the call", EXECUTOR, "order by d.business, d.seq desc) said", "order by d.business, d.seq) said", "executordb", DIRECTORY),
	m("manifest: an account the owner cannot recover goes live", MANIFEST, "if (m.account.owner_recoverable_verified_at === null) out.push(", "if (false) out.push(", "executor", LIVE),
	m("manifest: a manifest of another environment goes live", MANIFEST, "if (m.environment !== environment) out.push(", "if (false) out.push(", "executor", LIVE),
	m("manifest: a provider whose terms bar automated access goes live", MANIFEST, "if (!m.automated_access.allowed) out.push(", "if (false) out.push(", "executor", "G-24: a connector whose provider's terms do not allow automated access cannot go live"),
	// The audit job's restore: it freezes writes, rebuilds only the lost anchored events, and reopens only on a verified chain.
	m("restore: writes reopen on a chain that does not verify", RESTORE, "\t\t\tif (broken) return { rebuilt, verified: false };\n", "", "restoredb", RESTORE_FROZEN),
	m("restore: writes stay open while the restore rebuilds", RESTORE, '\tawait ctx.db.query("update write_freeze set frozen = true");\n', "", "restoredb", RESTORE_FROZEN),
	m("restore: anchored events the database still holds are rebuilt again", RESTORE, "if (e.seq === head + out.length + 1) out.push(e);", "out.push(e);", "restoredb", RESTORE_LOST),
	m("restore: the lost events are not put back", RESTORE, 'if (lost.length) await ctx.db.query("select restore_events($1::jsonb)", [JSON.stringify(lost)]);', "", "restoredb", RESTORE_LOST),
	// The company tools' provider.called row (G-70) and their owner stop.
	m("record: a tool call's row names another request's digest", RECORD, "request_sha256: requestDigest(r) }", 'request_sha256: requestDigest({ ...r, query: { at: "0" } }) }', "maindb", "G-70: a company tool's call records its provider.called row only for a tool and operation that tool_operation lists, with no connector and no business"),
	m("record: the company tools ignore the portfolio's stop", RECORD, "(scope = 'portfolio' or scope = 'entity' and scope_ref = $1)", "(scope = 'entity' and scope_ref = $1)", "maindb", TOOLS_STOP),
	m("record: a released stop still stops the company tools", RECORD, "class = 'stop' and released_at is null and", "class = 'stop' and", "maindb", TOOLS_STOP),
	m("record: another entity's stop stops the company tools", RECORD, "scope = 'entity' and scope_ref = $1)", "scope = 'entity' and $1::text is not null)", "maindb", TOOLS_STOP),
	// Batch 6 (lane E). A1: a venture's signup form reaches control's signupEndpoint through the public host.
	m("A1: the public host mounts no signup route", MAIN, "signup: { path: SIGNUP_PATH, handle: env.CONTROL_URL ? controlForward(env.CONTROL_URL, internalKey, SIGNUP_PATH, fetchFn) : unavailable },", "", "maindb", SIGNUP_FORWARD),
	m("A1: the forward to control drops the form's body", MAIN, 'body: req.body ?? "" });', 'body: "" });', "maindb", SIGNUP_FORWARD),
	m("A1: the host hands the signup handle no body", HOST, "body: req.body }, cfg.now())", 'body: "" }, cfg.now())', "host", SIGNUP_HOST),
	m("A1: the host's signup route takes any path that starts with its name", HOST, "url.pathname.startsWith(`${cfg.signup.path}/`)", "url.pathname.startsWith(cfg.signup.path)", "host", SIGNUP_HOST),
	// Batch 7 (lane R3a, L61 B). A customer's checkout reaches control's gated /checkout through the public host, and the
	// internal /checkout opens a hosted checkout and nothing else.
	m("L61 B: the public host mounts no checkout route", MAIN, "checkout: { path: CHECKOUT_PATH, handle: env.CONTROL_URL ?", 'checkout: { path: "/checkout-off", handle: env.CONTROL_URL ?', "maindb", CHECKOUT_FORWARD),
	m("L61 B: the forward names the path, not the URL on the public base", MAIN, "forward({ ...req, url: `${env.PUBLIC_BASE}${req.url}` })", "forward(req)", "maindb", CHECKOUT_FORWARD),
	m("L61 B: the internal /checkout runs any operation", MAIN, '(b.call as Call | undefined)?.operation === "checkout" ?', "true ?", "maindb", CHECKOUT_FORWARD),
	m("L61 B: the host serves a 303 without its Location", HOST, "...(page.location ? { location: page.location } : {})", "", "host", CHECKOUT_HOST),
	m("L61 B: the host's checkout route takes any path that starts with its name", HOST, "url.pathname.startsWith(`${cfg.checkout.path}/`)", "url.pathname.startsWith(cfg.checkout.path)", "host", CHECKOUT_HOST),
	m("A1: a signup path that does not decode throws", "packages/connectors/sendgrid/contact.ts", "const business = decoded(new URL(", "const business = decodeURIComponent(new URL(", "contactdb", "A1: a malformed address answers 400, an unknown business or a path that does not decode 404 and any other method 405, each writing nothing"),
	m("B2: a business with no postal address on file still gets a footer", MAIL_STORE, "return r && r.postal_address !== null ? {", "return r ? {", "maildb", SENDGRID_FOOTER),
	m("B2: the mail reader takes any business's sender and footer", MAIL_STORE, "from mail_footer where business = $1", "from mail_footer where business = $1 or true", "maildb", SENDGRID_FOOTER),
	m("B2: a reply takes the footer's Promise for the footer", "packages/connectors/m365-mail/mail.ts", "const parts = await cfg.footer(a.business);", "const parts = cfg.footer(a.business);", "maildb", MAIL_FOOTER),
	m("B2: a SendGrid send takes the sender's Promise for the sender", SENDGRID, "const from = await cfg.sender(a.business);", "const from = cfg.sender(a.business);", "maildb", SENDGRID_FOOTER),
	m("B2: the SendGrid check passes whatever the view answers", SENDGRID, "Promise.all([from, f]).then(([x, y]) => judge(x, y))", "Promise.all([from, f]).then(() => undefined)", "maildb", SENDGRID_FOOTER),
	m("B2: the executor sends without waiting for an adapter's check", "packages/executor/executor.ts", "await conn.adapter.check?.(req, action);", "conn.adapter.check?.(req, action);", "executordb", CHECK_AWAITED),
	m("B2: the direct seam records and sends without waiting for its check", "packages/executor/infra/send.ts", "await o.check?.(r, null, ref);", "o.check?.(r, null, ref);", "send", DIRECT_CHECK_AWAITED),
	m("A14: the project's first call claims no capability", PROJECT, "let claim: { capability: string; nonce: string } | null = { capability, nonce };", "let claim: { capability: string; nonce: string } | null = null;", "projectdb", PROJECT_MADE),
	m("A14: the CI template installs with no license exceptions", PROJECT, "await installCi(send, a.business, cfg.allowed, a.exceptions);", "await installCi(send, a.business, cfg.allowed, []);", "projectdb", PROJECT_MADE),
	m("A14: the runner's token is not kept", PROJECT, "await keep(a.business, runner.token);", "", "projectdb", PROJECT_MADE),
	m("A14: another project than the business's is made", PROJECT, "if (a.project !== a.business.toLowerCase()) return", "if (a.project === null) return", "projectdb", PROJECT_REFUSED),
	m("A14: the stored action's exceptions are not checked against the digest", PROJECT, 'v.value.kind !== "gitlab.create_project" || v.value.digest !== digestOf(a) ||', 'v.value.kind !== "gitlab.create_project" ||', "projectdb", PROJECT_REFUSED),
	m("A14: a create with no token keeper goes ahead", PROJECT, "const keep = cfg.keep;", "const keep = cfg.keep ?? (async () => {});", "projectdb", PROJECT_REFUSED),
	m("A14: /execute has no handler for gitlab.create_project", MAIN, 'if (kind !== "deploy.release" && kind !== "gitlab.create_project") return', 'if (kind !== "deploy.release") return', "maindb", PROJECT_EXECUTED),
	m("A14: the executor hands its project maker no token keeper", MAIN, "keep: keeper?.keep ?? null,", "keep: null,", "maindb", PROJECT_EXECUTED),
	// L17: the Key Vault keeper behind KEY_VAULT_URL.
	m("L17: KEY_VAULT_URL turns on no keeper", MAIN, "? keyVaultKeeper({ url: env.KEY_VAULT_URL, token: vaultToken, environment, fetchFn })", "? null", "maindb", KEEPER_MAIN),
	m("L17: the keeper writes a secret value into a log", VAULT, 'if (!r.ok) throw await refused(r, business, "the set");', 'console.log(`keeper: ${business} ${token}`);\n\t\tif (!r.ok) throw await refused(r, business, "the set");', "vault", KEEPER),
	m("L17: the keeper answers ok when Key Vault refuses", VAULT, 'if (!r.ok) throw await refused(r, business, "the set");', "", "vault", KEEPER),
	m("L17: the keeper's refusal carries Key Vault's message", VAULT, '?.error?.code;', '?.error?.message;', "vault", KEEPER),
	// L67: the vault check before the owner's clear, names only.
	m("L67: a held check answers true with no secret", VAULT, "(e: unknown) => (e instanceof VaultRefused ? false : Promise.reject(e))", "(e: unknown) => (e instanceof VaultMissing ? true : e instanceof VaultRefused ? false : Promise.reject(e))", "vault", VAULT_ABSENT),
	m("L67: /vault/absent returns a value", MAIN, '"/vault/absent": async (b) => ({ absent: await absentOf(', '"/vault/absent": async (b) => ({ values: await Promise.all((Array.isArray(b.names) ? b.names : []).map((n) => vault(String(b.connector) as ConnectorId, String(n)).then((c) => c.secret, () => null))), absent: await absentOf(', "maindb", VAULT_ABSENT_ROUTE),
	m("L67: /vault/absent asks another connector's scope", MAIN, "absentOf(vault, String(b.connector) as ConnectorId,", "absentOf(vault, PROCESS_SCOPE,", "maindb", VAULT_ABSENT_ROUTE),
	m("L17: the keeper's read takes Key Vault's 404 for a refusal", VAULT, "if (r.status === 404) return false;", "", "vault", KEEPER),
	m("L49: a create cut off after its claim records no receipt", PROJECT, 'await run.executed({ business: a.business, request, capability, result: { operation: "gitlab.create_project",', 'throw e; await run.executed({ business: a.business, request, capability, result: { operation: "gitlab.create_project",', "projectdb", PROJECT_CUT),
	m("L49: a new approval never reads the project it asked for, and asks for a second one", PROJECT, "const atPath = before.unrecorded || before.projects.length > 0 ? ", "const atPath = (false as boolean) ? ", "projectdb", PROJECT_CUT),
	m("L49: every run reuses a project at the business's path, whoever made it", PROJECT, "const found = atPath && (before.unrecorded || before.projects.includes(String(atPath.id))) ? atPath : null;", "const found = (await send(calls.project(a.business)).catch(() => null)) as { id: number } | null;", "projectdb", PROJECT_OUTSIDE),
	m("L49: a project counts as asked for by a claim of another business", PROJECT, "q.action ->> 'kind' = 'gitlab.create_project' and q.action ->> 'business' = $1)", "q.action ->> 'kind' = 'gitlab.create_project' and $1::text is not null)", "projectdb", PROJECT_OUTSIDE),
	m("L56: an earlier claimed run with a receipt counts as one that may have made the project", PROJECT, "where k.claimed_at is not null and not exists (select from receipt r where r.action_request = asked.id)) as unrecorded", "where k.claimed_at is not null) as unrecorded", "projectdb", PROJECT_TAKEN),
	m("L56: a project at the path is reused once any earlier receipt names a project", PROJECT, "before.projects.includes(String(atPath.id))", "before.projects.length > 0", "projectdb", PROJECT_SWAPPED),
	m("L56: a cut-off run's receipt does not count the project it left", PROJECT, "coalesce(r.result ->> 'project', r.result -> 'left' ->> 'project')", "r.result ->> 'project'", "projectdb", PROJECT_CUT),
	m("L56: a taken CI variable is created again, not updated in place", "packages/executor/deploy/ci.ts", "await send(ciCalls.updateVariable(business, key, value));", "await send(ciCalls.createVariable(business, key, value));", "projectdb", CI_UPDATED),
	m("L56: check lets the executor delete a CI variable", "packages/connectors/gitlab/gitlab.ts", 'if (r.method !== "POST" && r.method !== "PUT") throw new Disallowed(', "if (false) throw new Disallowed(", "gitlab", CI_VARIABLE_RULES),
	m("L56: a CI variable update may set more than its value, protected and masked", "packages/connectors/gitlab/gitlab.ts", ': ["value", "protected", "masked"], "a CI variable");', ': ["value", "protected", "masked", "key", "environment_scope", "variable_type"], "a CI variable");', "gitlab", CI_VARIABLE_RULES),
	m("L56: a CI variable update needs no action request", "packages/db/migrations/0057_ci_variable_update.sql", "insert into capability_operation values ('gitlab', 'variables.update');", "", "processordb", "17-audit: the database's capability_operation rows are every connector manifest's writes its adapter does not send without a capability"),
	m("L56: a reused project keeps the runner a crashed run left", PROJECT, "await send(calls.deleteRunner(r.id));", "void r;", "projectdb", RUNNER_ORPHAN),
	m("L56: a reused project loses every project runner, the office's or not", PROJECT, 'r.runner_type === "project_type" && r.description === runnerJob(business)', 'r.runner_type === "project_type"', "projectdb", RUNNER_ORPHAN),
	m("L56: check lets any run delete a runner", "packages/connectors/gitlab/gitlab.ts", 'if (action?.kind !== "gitlab.create_project" || ', "if (false || ", "gitlab", "L56: a runner is deleted by its id only under a gitlab.create_project, and the fake deletes it once"),
	m("L56: an earlier claimed run with no receipt never counts", PROJECT, "exists (select from capability k join asked on asked.id = k.action_request", "false and exists (select from capability k join asked on asked.id = k.action_request", "projectdb", PROJECT_UNRECORDED),
	m("L49: a run makes a runner although the keeper holds its token", PROJECT, "if (!(await cfg.held?.(a.business))) {", "if (true) {", "projectdb", PROJECT_KEPT),
	m("L49: a create refused at its claim records a receipt for the run that holds it", PROJECT, "if (claim !== null) {", "if (false) {", "projectdb", PROJECT_MADE),
	m("L49: the executor hands its project maker no keeper read", MAIN, "held: keeper?.held,", "held: undefined,", "maindb", PROJECT_EXECUTED),
	m("B3: a library publish claims no capability", PUBLISH, "let claim: { capability: string; nonce: string } | null = { capability, nonce };", "let claim: { capability: string; nonce: string } | null = null;", "maindb", LIBRARY_PUBLISHED),
	m("B3: a library publish runs an action its capability's digest does not cover", PUBLISH, 'v.value.kind !== "library.publish" || v.value.digest !== digestOf(a) ||', 'v.value.kind !== "library.publish" ||', "maindb", LIBRARY_PUBLISHED),
	m("B3: a library call is sent with no provider.called row", PUBLISH, 'await run.called({ kind: "library.publish", business: a.business, request, operation: c.operation, call_sha256: requestDigest(r), claim });', "", "maindb", LIBRARY_PUBLISHED),
	m("L49: a publish cut off after its claim records no receipt", PUBLISH, 'await run.executed({ business: a.business, request, capability, result: { operation: "library.publish",', 'throw e; await run.executed({ business: a.business, request, capability, result: { operation: "library.publish",', "maindb", PUBLISH_CUT),
	m("L49: a publish refused at its claim records a receipt for the run that holds it", PUBLISH, "if (claim !== null) {", "if (false) {", "maindb", PUBLISH_CUT),
	m("B3: the executor serves no /library/publish route", MAIN, '"/library/publish": async (b) => {', '"/library/unpublished": async (b) => {', "maindb", LIBRARY_PUBLISHED),
	m("A10: a preview does not read the app's venture tag", DEPLOY, "const mine = await ventureApp(x.business, r);", "const mine = { ok: true as const, app: await appOf(r) };", "deploy", VENTURE_APP),
	m("A10: a release does not read the app's venture tag", DEPLOY, "const mine = await ventureApp(a.business, r);", "const mine = { ok: true as const };", "deploy", VENTURE_APP),
	m("A10: an untagged app passes as the business's", DEPLOY, "return tag === business ? {", "return tag === business || tag === undefined ? {", "deploy", VENTURE_APP),
	m("A10: an app tagged for any business passes", DEPLOY, "return tag === business ? {", "return tag !== undefined ? {", "deploy", VENTURE_APP),
	// A13: a launch plan's partner connector serves its venture's launch tests before it is live, and nothing else.
	m("A13: a partner connector under test serves an operating venture", EXECUTOR, "b.state = 'incubating' and c.provider in (", "b.state is not null and c.provider in (", "executordb", LAUNCH_TESTS),
	m("A13: a call finds no connector control wrote after the start", EXECUTOR, "const conn = find() ?? (await load(), find());", "const conn = find();", "executordb", LAUNCH_TESTS),
	m("A13: a loaded connector under test serves a call after it left the test", EXECUTOR, 'return now?.serves === true ? conn : refuse("no_connector");', "return conn;", "executordb", LAUNCH_TESTS),
	m("A13: the Stripe webhook takes a connector in any state", MAIN, "and c.provider = 'stripe' and ${SERVES}", "and c.provider = 'stripe' and c.state is not null", "maindb", LAUNCH_TESTS_MAIN),
	m("B1: the executor's receiver carries no payer key", MAIN, "now: () => Math.floor(now() / 1000), payerKey });", "now: () => Math.floor(now() / 1000) });", "maindb", "B1: the executor stores a sale's payer as the HMAC of its billing address under the payer key in its vault, and does not start without the key"),
	m("L165: the executor starts without the payer key", MAIN, "await own(PAYER_KEY).catch(refused)", 'await own(PAYER_KEY).catch(() => "")', "maindb", "B1: the executor stores a sale's payer as the HMAC of its billing address under the payer key in its vault, and does not start without the key"),
	m("A13: a preview names only a live Container Apps connector", MAIN, "c.state in ('approved', 'tested', 'live') order by c.id limit 1", "c.state in ('live') order by c.id limit 1", "maindb", LAUNCH_TESTS_MAIN),
	// L29: the runner image's pinned third-party copies.
	m("L29: the image check takes a copy at any commit", THIRD_PARTY, "return head === p.commit ? [] :", "return head !== null ? [] :", "thirdparty", THIRD_PARTY_TEST),
	m("L29: the install places a checkout that is not the pinned commit", THIRD_PARTY, "if (head !== p.commit) throw", "if (head === null) throw", "thirdparty", THIRD_PARTY_TEST),
	// L30: a sandboxed task's project token.
	m("L30: the executor mints on a business of another entity", "packages/executor/infra/project.ts", "select from business where id = $1 and entity = $2", "select from business where entity = $2 or id = $1", "maindb", SANDBOX_TOKEN),
	// L40: the night's fake GitLab keeps its data across an executor restart.
	m("L40: a loaded fake drops the saved projects", GITLAB_FAKE, "for (const [k, v] of theirs) mine.set(k, v);", "void theirs;", "gitlab", GITLAB_SAVED),
	m("L40: a loaded fake drops the saved tokens and runners", GITLAB_FAKE, "mine.splice(0, mine.length, ...theirs);", "void theirs;", "gitlab", GITLAB_SAVED),
	m("L40: a loaded fake reuses the saved ids", GITLAB_FAKE, "this.next = s.next;", "void s.next;", "gitlab", GITLAB_SAVED),
	m("L30: tokens.create is no tool operation", "packages/db/migrations/0055_sandbox_token.sql", "values ('gitlab', 'tokens.create')", "values ('gitlab', 'tokens.list')", "maindb", SANDBOX_TOKEN),
	m("L75: the entry names the wrong business", ENTRY, "select s.id, s.connector, k.business, s.mailbox", "select s.id, s.connector, (select min(business) from connector) as business, s.mailbox", "entry", "L75: the entry names each subscription with its own connector's business, a connector of another entity's business included"),
	m("L79: the mint's 404 still answers 500", "packages/executor/infra/project.ts", "expires)).catch((e: unknown) => (errorStatus(e) === 404 ? null", "expires)).catch((e: unknown) => (errorStatus(e) === 0 ? null", "maindb", NO_PROJECT),
	m("L79: every mint failure answers no_project", "packages/executor/infra/project.ts", "expires)).catch((e: unknown) => (errorStatus(e) === 404 ? null : Promise.reject(e)))", "expires)).catch(() => null)", "maindb", NO_PROJECT),
	m("L79: the port answers no_project 200", "packages/executor/main.ts", "new StatusAnswer(409, { code: t.reason })", "new StatusAnswer(200, { code: t.reason })", "maindb", NO_PROJECT),
	// L39: the dispatch minute's read of each venture's default-branch head.
	m("L39: the dispatch minute reads no heads", RUNNERS, "...(running ? ((await heads?.())?.unread ?? []) : [])", "", "runners", HEAD_READS),
	m("L39: a deallocated VM's minute reads heads", RUNNERS, "...(running ? ((await heads?.())?.unread ?? []) : [])", "...((await heads?.())?.unread ?? [])", "runners", HEAD_READS),
	m("L39: a head a finished ci_result names is read again", RUNNERS, "[business, commit, FINISHED])).rowCount) continue;", "[business, commit, FINISHED])).rowCount === -1) continue;", "runners", HEAD_READS),
	m("L39: the head is another branch's", "packages/executor/deploy/ci.ts", 'ciCalls.branch(business, "main")', 'ciCalls.branch(business, "feature-a")', "runners", HEAD_READS),
	m("L39: heads are read only for a request control moved to succeeded", RUNNERS, HEADS_DONE, "q.state = 'succeeded' order by 1", "projectdb", HEADS_CLAIMED),
	m("L45: heads are read for a create whose receipt records no effect", RUNNERS, HEADS_DONE, "true\n\t\t\tand not exists", "projectdb", HEADS_CLAIMED),
	m("L45: heads are read for a claimed create whose run failed", RUNNERS, `from receipt r join action_request q on q.id = r.action_request\n\t\tjoin business b on b.id = q.action ->> 'business'\n\t\twhere b.entity = $1 and q.action ->> 'kind' = 'gitlab.create_project' and ${HEADS_DONE}`, `from capability r join action_request q on q.id = r.action_request\n\t\tjoin business b on b.id = q.action ->> 'business'\n\t\twhere b.entity = $1 and q.action ->> 'kind' = 'gitlab.create_project' and r.claimed_at is not null order by 1`, "projectdb", HEADS_CLAIMED),
	m("L39: an owner stop fails the dispatch minute", RUNNERS, "the first dispatch after the stop lifts reads what finished meanwhile.\n\t\t\t\tif (e instanceof OwnerStopped) break;", "", "runners", HEADS_STOPPED),
	m("L45: a failed head read fails the dispatch minute", RUNNERS, HEAD_UNREAD, "throw e;", "runners", HEADS_UNREAD),
	m("L45: a failed head read is skipped unrecorded", RUNNERS, HEAD_UNREAD, "", "runners", HEADS_UNREAD),
	m("L45: a project's create runs on a deallocated VM", MAIN, 'inUse("create_project", () => makeProject!(signed, stored))', "makeProject!(signed, stored)", "maindb", IN_USE),
	m("L45: a library tag runs on a deallocated VM", MAIN, 'inUse("library_publish", () => publishLibrary(signed, stored))', "publishLibrary(signed, stored)", "maindb", IN_USE),
	// L48: the executor deploys the library template control hands it only when it hashes to the plan's SHA-256.
	m("L48: the executor deploys a template that is not the plan's", APPLIER, "if (!t || templateSha(t.body) !== t.sha256) return null;", "if (!t) return null;", "applier", TEMPLATE_HASH),
	m("L48: the executor deploys with other parameters than the template's", APPLIER, "if (names.join() !== Object.keys(t.variables).sort().join()) return null;", "", "applier", TEMPLATE_HASH),
	// L131: a removal deletes the resource by its id.
	m("L131: a removal deploys its template and makes the resource again", APPLIER, "if (call.change === \"remove\") return remove(call, recheck);", "", "applier", REMOVALS[0]),
	m("L131: a removal sends no delete", APPLIER, "await cfg.send({ operation: x.remove, params: x.params, query: x.query, body: null, key: call.idempotency_key }).catch(missing);", "", "applier", REMOVALS[0]),
	m("L131: a removal is done before the resource is gone", APPLIER, "while (await found(x)) {", "while (false) {", "applier", REMOVALS[0]),
	m("L131: a resource already gone fails its removal", APPLIER, "key: call.idempotency_key }).catch(missing);", "key: call.idempotency_key });", "applier", REMOVALS[0]),
	m("L131: a removal runs past control's check", APPLIER, "if (refused) return { outcome: \"refused\", refused };\n\t\t// One already", "// One already", "applier", REMOVALS[1]),
	m("L131: a removal takes another template's api-version", APPLIER, "const version = t && templateSha(t.body) === t.sha256 ?", "const version = t ?", "applier", REMOVALS[1]),
	m("L131: a nested resource is deleted as its parent", APPLIER, "const depth = DEPTHS[rest.length / 2 - 1];", "const depth = DEPTHS[0];", "applier", REMOVALS[2]),
	m("L131: a removal whose resource is still there counts as landed", APPLIER, "if (x && !there) return removed(call);", "if (x) return removed(call);", "applier", REMOVALS[3]),
	m("L131: a removal under way counts as not landed", APPLIER, "=== \"Deleting\" ? \"running\" : \"not_found\"", "=== \"Deleting\" ? \"not_found\" : \"not_found\"", "applier", REMOVALS[3]),
	// L45: the executor's /infra/apply refuses a change under an owner stop, and /infra/reconcile looks each attempt up.
	m("L45: the executor's /infra/apply deploys under an owner stop", INFRA_PORT, 'return hold ? { reason: "blocked", blockers: [{ blocker: "owner_stop", hold }] } : null;', "return null;", "infraport", PORT_STOP),
	m("L45: the executor's /infra/apply takes a call that names no Azure resource", INFRA_PORT, "if (!resource.ok) throw new Error(`the change's ${resource.errors.join(\"; \")}`);", "", "infraport", PORT_STOP),
	m("L45: the executor's /infra/reconcile withdraws a change still inside the landing bound", INFRA_PORT, "pending: async () => attempts, record: async () => {}, now: cfg.now", "pending: async () => attempts, record: async () => {}, now: cfg.now, landingMs: 0", "infraport", PORT_LOOKUP),
	// L52: the fake Resource Manager's succeeded deployment makes its template's container app, as the night's apply needs.
	m("L52: the fake's succeeded deployment makes no app", AZURE_FAKE, "this.onDeployed(d.body);", "", "infraport", FAKE_APP),
	m("L52: the fake's deployment makes its app on every read", AZURE_FAKE, 'if (state === "Succeeded" && !d.made) {', 'if (state === "Succeeded") {', "infraport", FAKE_APP),
	m("L52: the fake's failed deployment makes its app", AZURE_FAKE, 'if (state === "Succeeded" && !d.made) {', 'if (state !== "Running" && !d.made) {', "infraport", FAKE_APP),
	m("L52: the fake's deployment makes its app untagged", APPS_FAKE, "value(r.properties?.template?.revisionSuffix), tags, containers);", "value(r.properties?.template?.revisionSuffix), {}, containers);", "infraport", FAKE_APP),
	m("L52: the fake's deployment makes every resource an app", APPS_FAKE, 'if (r.type !== "Microsoft.App/containerApps" || this.apps.has(name)) continue;', "if (this.apps.has(name)) continue;", "infraport", FAKE_APP),
	m("L52: the fake's deployment replaces an app that exists", APPS_FAKE, 'if (r.type !== "Microsoft.App/containerApps" || this.apps.has(name)) continue;', 'if (r.type !== "Microsoft.App/containerApps") continue;', "infraport", FAKE_APP),
	// L47 (G-25): a mail.send stores no address. It binds one row and its address's SHA-256, and the executor reads the
	// row at send time and hands the address to the adapter only when it hashes to the approval's.
	m("L47: authority stores a new message's address in its action", AUTHORITY, "return { ...d, recipient_sha256: recipientSha256(String(to?.address)),", "return { ...d, recipients: [String(to?.address)], recipient_sha256: recipientSha256(String(to?.address)),", "sendgriddb", L47_BOUND),
	m("L47: authority stores a reply's address in its action", AUTHORITY, "return { ...d, recipient_sha256: recipientSha256(String(m.from_address)),", "return { ...d, recipients: [String(m.from_address)], recipient_sha256: recipientSha256(String(m.from_address)),", "maildb", REPLY_RESULT),
	m("L47: a new message binds no contact row", AUTHORITY, "contact: String(to?.seq)", "contact: null", "sendgriddb", L47_BOUND),
	// L69: control's sender rule takes the SendGrid connector the executor serves, so an incubating venture's approved
	// connector sends its first message, its launch test, and a live venture's still needs a live one.
	m("L69: an incubating venture's approved SendGrid connector is no sender", AUTHORITY, "c.provider = $2 and ${SERVED}`", "c.provider = $2 and c.state = 'live'`", "sendgriddb", L69_SENDER),
	m("L69: a live venture's approved SendGrid connector sends", AUTHORITY, "c.state in ('approved', 'tested') and b.state = 'incubating' and c.provider in", "c.state in ('approved', 'tested') and b.state is not null and c.provider in", "sendgriddb", L69_SENDER),
	m("L47: a reply binds another address's hash than its sender's", AUTHORITY, "recipientSha256(String(m.from_address))", "recipientSha256(String(m.mailbox))", "maildb", REPLY_RESULT),
	m("L47: the executor hands the adapter the stored action without its address", EXECUTOR, "const a = await addressed(stored);", "const a = stored;", "sendgriddb", SENDGRID_RESULT),
	m("L47: the executor reads the customer's latest contact, not the bound row", EXECUTOR, "from customer_contact where business = $1 and customer = $2 and seq = $3", "from customer_contact where business = $1 and customer = $2 and $3::bigint > 0 order by seq desc limit 1", "sendgriddb", L47_CHANGED),
	m("L47: the executor sends to a contact row that no longer hashes to the approval", EXECUTOR, '\t\tif (recipientSha256(address) !== a.recipient_sha256) return refuse("recipient_mismatch");\n', "", "sendgriddb", L47_REFUSED),
	m("L47: the executor sends to a lead message that no longer hashes to the approval", EXECUTOR, '\t\tif (recipientSha256(address) !== a.recipient_sha256) return refuse("recipient_mismatch");\n', "", "maildb", L47_REPLY_REFUSED),
	m("L47: a missing contact row passes the stored action on", EXECUTOR, 'if (typeof address !== "string") return refuse("recipient_missing");', 'if (typeof address !== "string") return a;', "sendgriddb", L47_REFUSED),
	m("L47: a missing lead message passes the stored action on", EXECUTOR, 'if (typeof address !== "string") return refuse("recipient_missing");', 'if (typeof address !== "string") return a;', "maildb", L47_REPLY_REFUSED),
	m("L47: the suppression check reads the stored action, not the bound address", EXECUTOR, '[a.business, (a as Addressed).address])).rowCount) refuse("suppressed");', '[a.business, (a as unknown as { recipients?: string[] }).recipients?.[0]])).rowCount) refuse("suppressed");', "sendgriddb", SENDGRID_SUPPRESSED),
	m("L47: the reply adapter sends to an address the approval did not bind", MAIL, '\tif (sha256(address) !== a.recipient_sha256) return "the recipient is not the address the approval bound";\n', "", "mailunit", "Unit: a reply to a recipient outside the data-flow table is rejected before the provider call"),
	m("L47: SendGrid sends to an address the approval did not bind", MAIL, '\tif (sha256(address) !== a.recipient_sha256) return "the recipient is not the address the approval bound";\n', "", "sendgridunit", "only a new message to a customer, with a subject line, goes through this connector"),
	// L58 (G-25): a confirmation body names the new address only masked, stored and sent.
	m("L58: the confirmation body names the new address in clear", SG_CONTACT, "send your mail to ${masked(address)} from now on", "send your mail to ${address} from now on", "sendgriddb", "Result: a new contact's confirmation link reaches the old address, and only its POST confirms the new one"),
	m("L58: the mask keeps the whole local part", SG_CONTACT, "`${first(local)}***@", "`${local}***@", "sendgridunit", MASKED),
	m("L58: a domain with no dot shows its first character", SG_CONTACT, 'dot < 0 ? "***" :', "dot < 0 ? `${first(domain)}***` :", "sendgridunit", MASKED),
	m("L58: the mask shows the domain's first dot-label, not its last", SG_CONTACT, "domain.slice(dot)", 'domain.slice(domain.indexOf("."))', "sendgridunit", MASKED),
	m("L51: the executor's role reads every column of a contact row", "packages/db/grants.sql", "grant select (business, customer, seq, address) on table customer_contact to office_executor;", "grant select on table customer_contact to office_executor;", "sendgriddb", L51_GRANT),
	// L121: the automatic bank feed's read at Mercury, and the internal port that serves it.
	m("L121: the bank is read under an owner stop", "packages/executor/main.ts", "credential: () => vault(PROCESS_SCOPE, BANK_FEED_TOKEN), stopped,", "credential: () => vault(PROCESS_SCOPE, BANK_FEED_TOKEN), stopped: () => false,", "maindb", BANK_PORT),
	m("L121: a missing feed token fails the read", "packages/executor/main.ts", '((await bankToken()) ? statement() : { ok: false, reason: "no_token" })', "statement()", "maindb", BANK_PORT),
	m("L121: a pending transaction is a line", MERCURY, "if (t.postedAt === null || t.postedAt === undefined) return null;", "if (t.postedAt === null || t.postedAt === undefined) t.postedAt = t.createdAt;", "mercury", BANK_LINES),
	m("L121: the feed reads only the first page", MERCURY, "if (got.length < PAGE) return out;", "return out;", "mercury", "the feed reads every page, and an account with a second page misses no line"),
	m("L121: a balance that moved during the read is taken", MERCURY, "after.id === before.id && after.balance === before.balance", "after.id === before.id", "mercury", "a balance that moves while the pages are read starts the read again, and one that keeps moving is refused"),
	m("L121: a second checking account is ignored", MERCURY, "if (!one || found.length > 1) return", "if (!one) return", "mercury", "the feed refuses an account it cannot be sure of: none, or a second checking account, where a savings account is not one"),
	m("L121: a development executor reads the live bank", MERCURY, 'environment === "production" ? text : text.replaceAll(', 'environment ? text : text.replaceAll(', "mercury", "G-57: the manifest builds nothing but the two reads, on the sandbox in development and the live host in production"),
	m("L121: Mercury's error text reaches the message", MERCURY, "throw new MercuryError(res.status, r.path);", "throw new Error(text);", "mercury", "the transport sends the token as a bearer and once, and an error names the status and path, never the token or Mercury's text"),
	// L141: the image build itself.
	m("L141: a build starts while GitLab is stopped", IMAGE, "if (running && !(await each(", "if (!(await each(", "image", GITLAB_OFF),
	m("L141: the repository's own Dockerfile is built", IMAGE, "source = beside(archive, DOCKERFILE, DOCKERFILE_TEXT);", "source = beside(archive, DOCKERFILE, \"FROM scratch\");", "image", PACKED),
	m("L141: the row is written after the build is asked for", IMAGE, "const id = await cfg.builds.queue(business, commit);\n\t\tconst body", "const id = \"1\";\n\t\tsetImmediate(() => void cfg.builds.queue(business, commit));\n\t\tconst body", "image", PACKED),
	m("L141: a build signs in as nobody", IMAGE, "credentials: { sourceRegistry: { identity: \"[caller]\" } },", "", "image", PACKED),
	m("L141: a build is not pushed", IMAGE, "isPushEnabled: true,", "isPushEnabled: false,", "image", PACKED),
	m("L141: the upload is not recorded", IMAGE, "await cfg.recordBlob(\"source.upload\", storage);", "", "image", PACKED),
	m("L141: a run's image in another repository is taken", IMAGE, " && image?.repository === repositoryOf(b.business)", "", "image", NO_VERDICT),
	m("L141: a lost run is read as still running", IMAGE, "return interrupted(`Azure knows no run ${b.run}.`);", "return;", "image", NO_VERDICT),
	m("L141: a build is tried without end", IMAGE, "b.tries >= TRIES ? {", "b.tries > 1_000 ? {", "image", NO_VERDICT),
	m("L141: a canceled run is the commit's failure", IMAGE, "if (status === \"Failed\" || status === \"Timeout\")", "if (status === \"Failed\" || status === \"Timeout\" || status === \"Canceled\")", "image", NO_VERDICT),
	m("L141: a build past its time is never ended", IMAGE, "if (status === \"Failed\" || status === \"Timeout\")", "if (status === \"Failed\")", "image", FAILED_LOG),
	m("L141: the log keeps its terminal codes", IMAGE, "s.replace(/\\x1b\\[[0-9;?]*[A-Za-z]/g, \"\")", "s", "image", FAILED_LOG),
	m("L141: a start whose answer was lost waits for ever", IMAGE, "if (cfg.now() - Date.parse(b.queued_at) >= LOST_MS) await", "if (cfg.now() < 0) await", "image", LOST_START),
	m("L141: a start whose answer was lost is given up at once", IMAGE, "if (cfg.now() - Date.parse(b.queued_at) >= LOST_MS) await", "await", "image", LOST_START),
	m("L141: a build Azure refused stays queued", IMAGE, "status >= 400 && status < 500)) await cfg.builds.end(", "status >= 600)) await cfg.builds.end(", "image", LOST_START),
	m("L141: a failure of Azure's own reads as a refusal", IMAGE, "status >= 400 && status < 500)) await cfg.builds.end(", "status >= 400)) await cfg.builds.end(", "image", LOST_START),
	m("L141: a source that is too large is asked for every minute", IMAGE, "if (!(e instanceof ArchiveTooLarge || e instanceof BadTar)) throw e;", "if (!(e instanceof BadTar)) throw e;", "image", BAD_SOURCE),
	m("L141: a GitLab that does not answer fails the commit", IMAGE, "if (!(e instanceof ArchiveTooLarge || e instanceof BadTar)) throw e;", "if (!(e instanceof Error)) throw e;", "image", BAD_SOURCE),
	m("L141: an owner stop is a failed build", IMAGE, "if (e instanceof OwnerStopped) return false;", "", "image", BUILDS_STOPPED),
	m("L141: the app's image runs as root", VENTURE_IMAGE, "USER 65532:65532", "USER 0:0", "image", BUILD_FILE),
	// Its record.
	m("L141: a commit whose latest CI is red is built", BUILD_RECORD, "where (select l.green from ci_result l where l.business = g.business and l.commit_sha = g.commit_sha order by l.id desc limit 1)", "where true", "imagedb", DUE_ONCE),
	m("L141: an older commit's CI read again is built", BUILD_RECORD, "order by r.business, min(r.id) desc", "order by r.business, max(r.id) desc", "imagedb", DUE_ONCE),
	m("L141: a closing venture's commit is built", BUILD_RECORD, "where b.entity = $1 and b.state not in ('winding_down', 'commercially_closed', 'financially_closed') and r.green\n\t\t\t\t\t\tgroup by", "where b.entity = $1 and r.green\n\t\t\t\t\t\tgroup by", "imagedb", DUE_ONCE),
	m("L141: every entity's open builds are read", BUILD_RECORD, "where b.entity = $1 and i.state in ('queued', 'running') order by i.id", "where $1::text is not null and i.state in ('queued', 'running') order by i.id", "imagedb", DUE_ONCE),
	m("L141: a build under way is an image", BUILD_RECORD, "where business = $1 and commit_sha = $2 and state = 'built'", "where business = $1 and commit_sha = $2 or state = 'built'", "imagedb", DUE_ONCE),
	m("L141: a failed commit is built again", BUILD_RECORD, "(i.state in ('queued', 'running', 'built', 'failed') or", "(i.state in ('queued', 'running', 'built') or", "imagedb", DUE_AGAIN),
	m("L141: a refused build is asked for again at once", BUILD_RECORD, " or i.state = 'refused' and i.ended_at > $2))", " or $2::timestamptz is null))", "imagedb", DUE_AGAIN),
	m("L141: a refused build counts against the commit", BUILD_RECORD, "and e.state = 'interrupted') + 1 as tries", "and e.state in ('interrupted', 'refused')) + 1 as tries", "imagedb", DUE_AGAIN),
	m("L141: a build's event carries the log", BUILD_RECORD, "state: ended.state, image, at: iso() } };", "state: ended.state, image, detail, at: iso() } };", "imagedb", DUE_AGAIN),
	m("L141: the database builds a red commit", BUILDS_SQL, "order by c.id desc limit 1), false) is not true then", "order by c.id desc limit 1), true) is null then", "imagedb", BUILD_RULES),
	m("L141: two builds of one commit run at once", BUILDS_SQL, "create unique index image_build_once", "create index image_build_once", "imagedb", BUILD_RULES),
	m("L141: an image is built by no run", BUILDS_SQL, "old.state = 'queued' and new.state in ('running', 'failed',", "old.state = 'queued' and new.state in ('running', 'built', 'failed',", "imagedb", BUILD_RULES),
	m("L141: an image may be another venture's", BUILDS_SQL, "'%/ventures/' || replace(lower(new.business), '_', '\\_') || '@%' then", "'%/ventures/%' then", "imagedb", BUILD_RULES),
	// The preview and the release.
	m("L141: a preview drops the app's settings", DEPLOY, "containers: [{ ...kept, image }, ...others.map(sent)]", "containers: [{ name: kept.name, image }, ...others.map(sent)]", "deploy", KEEPS_APP),
	m("L141: a preview keeps the start command of the image before", DEPLOY, "const { command: _command, args: _args, ...kept } = sent(first);", "const kept = sent(first);", "deploy", KEEPS_APP),
	m("L141: a preview drops the app's other containers", DEPLOY, "containers: [{ ...kept, image }, ...others.map(sent)]", "containers: [{ ...kept, image }]", "deploy", KEEPS_APP),
	m("L141: the pull identity reaches the app's containers", DEPLOY, "{ identity: cfg.pullIdentity, lifecycle: \"None\" }]", "{ identity: cfg.pullIdentity, lifecycle: \"All\" }]", "deploy", PULLS),
	m("L141: a pull identity with another lifecycle is left", DEPLOY, "mine(i.identity) && i.lifecycle === \"None\")", "mine(i.identity))", "deploy", PULLS),
	m("L141: the app's own identity is taken away", DEPLOY, "type: /SystemAssigned/.test(a.identity?.type ?? \"\") ? \"SystemAssigned,UserAssigned\" : \"UserAssigned\"", "type: \"UserAssigned\"", "deploy", PULLS),
	m("L141: a preview runs a revision with another image", DEPLOY, "if (had !== undefined && had !== image) return", "if (had === null) return", "releasedb", IMAGE_CLASH),
	m("L141: a release ships an image nobody checked", DEPLOY, "if (images.get(a.revision) !== a.image) return", "if (!images.has(a.revision)) return", "releasedb", IMAGE_CHECKS),
	m("L141: the image builds wait for the VM", RUNNERS, "...((await images?.(running)) ?? [])", "...(running ? ((await images?.(running)) ?? []) : [])", "runners", IMAGE_MINUTE),
	m("L141: the image builds are told the VM always runs", RUNNERS, "await images?.(running)", "await images?.(true)", "runners", IMAGE_MINUTE),
	m("L141: the ventures' apps start with no registry", MAIN, "if (env.VENTURE_APPS && !(env.VENTURE_REGISTRY && env.VENTURE_PULL_IDENTITY))", "if (env.VENTURE_APPS && !(env.VENTURE_REGISTRY || env.VENTURE_PULL_IDENTITY))", "maindb", START_REFUSED),
	m("L141: a pull identity is any text", MAIN, "if (env.VENTURE_PULL_IDENTITY && !PULL_IDENTITY.test(env.VENTURE_PULL_IDENTITY))", "if (env.VENTURE_PULL_IDENTITY === \"\")", "maindb", START_REFUSED),
	// The two files of a build at Azure's storage, and the commit's own files.
	m("L141: a signed address on any host is followed", BLOB, " || !BLOB_HOST.test(u.hostname)", "", "blob", BLOB_HOST_TEST),
	m("L141: a signed address on a longer name is followed", BLOB, "\\.blob\\.core\\.windows\\.net$/", "\\.blob\\.core\\.windows\\.net/", "blob", BLOB_HOST_TEST),
	m("L141: a signed address may name a port", BLOB, " || u.port !== \"\"", "", "blob", BLOB_HOST_TEST),
	m("L141: the source follows a redirect", BLOB, "redirect: \"error\"", "redirect: \"follow\"", "blob", BLOB_PUT),
	m("L141: all of a log is read", BLOB, ".subarray(-keep)", "", "blob", BLOB_TAIL),
	m("L141: a refused upload names its signed address", BLOB, "throw new Error(`blob: ${res.status} to ${init.method} on ${u.host}`);", "throw new Error(`blob: ${res.status} to ${init.method} on ${u.href}`);", "blob", BLOB_ERRORS),
	m("L141: a damaged archive is read", TAR, "if (octal(h.subarray(148, 156)) !== sumOf(h)) throw", "if (octal(h.subarray(148, 156)) < 0) throw", "tar", TAR_BAD),
	m("L141: a file cut off by the end is read", TAR, "if (body.length !== size) throw", "if (body.length > size) throw", "tar", TAR_BAD),
	m("L141: a long name is cut", TAR, "next = { path: p.get(\"path\") ?? next.path,", "next = { path: next.path,", "tar", TAR_READ),
	m("L141: an archive may name a branch", "packages/connectors/gitlab/gitlab.ts", "if (ARCHIVE_ROUTE.test(r.path) && !COMMIT.test(r.query.sha ?? \"\")) throw", "if (ARCHIVE_ROUTE.test(r.path) && r.query.sha === undefined) throw", "gitlab", ARCHIVE_CALL),
	m("L141: an archive of any size is held", "packages/connectors/gitlab/transport.ts", "if (!archive || size <= (o.archiveLimit ?? ARCHIVE_LIMIT)) return;", "if (!archive || size >= 0) return;", "transport", ARCHIVE_BYTES),
	m("L141: an archive is read as text", "packages/connectors/gitlab/transport.ts", "if (archive) return resolve(all);", "if (archive) return resolve(all.toString(\"utf8\"));", "transport", ARCHIVE_BYTES),
	m("L141: an error on the archive's path is its bytes", "packages/connectors/gitlab/transport.ts", "const archive = ARCHIVE_ROUTE.test(r.path) && status >= 200 && status <= 299;", "const archive = ARCHIVE_ROUTE.test(r.path);", "transport", ARCHIVE_BYTES),
	// L142: the job a venture's CI runs in.
	m("L156: a venture's runner job runs in another environment", "packages/control/infra/stack/runner-job.json", "'cae-runners'", "'cae-sandbox'", "template", "runners and sandboxes have no route to the control plane, runners admit only their own environment, and a venture's runner job runs there (G-77, L142, L156)"),
	m("L142: the job's identity reaches the CI job", RUNNER_JOB, "JSON.stringify(c.identitySettings) === JSON.stringify([{ identity: ids[0], lifecycle: \"None\" }])", "(c.identitySettings ?? []).length === 1", "ci", RUNNER_JOB_TEST),
	m("L142: the job may hold a second identity", RUNNER_JOB, "ids.length === 1 && j.identity.type", "ids.length >= 1 && j.identity.type", "ci", RUNNER_JOB_TEST),
	m("L142: the job pulls its image with a password", RUNNER_JOB, "JSON.stringify(Object.keys(c.registries[0]).sort()) !== '[\"identity\",\"server\"]' || c.registries[0].identity !== ids[0]", "false", "ci", RUNNER_JOB_TEST),
	m("L142: the runner does not trust GitLab's certificate", RUNNER_JOB, "if (JSON.stringify(ca) !== JSON.stringify(mounted)) out.push(", "if (ca.length > 1) out.push(", "ci", RUNNER_JOB_TEST),
	m("L142: the job may mount any file", RUNNER_JOB, "if (volumes.length !== 1 || volumes[0].storageType !== \"Secret\" ||", "if (volumes.length < 1 ||", "ci", RUNNER_JOB_TEST),
	// L143: the web reader.
	m("L143: a page leaves for a site the task may not read", WEB_SITES, "if (!hosts.includes(url.hostname)) return no(", "if (hosts.length === 0) return no(", "sites", WEB_ADDRESS),
	m("L143: an address carries a port or a login", WEB_SITES, " || url.port !== \"\" || url.username !== \"\" || url.password !== \"\"", "", "sites", WEB_ADDRESS),
	m("L143: an address carries personal data once it is encoded", WEB_SITES, "return redact(decoded(url.href), \"store\") === decoded(url.href)", "return redact(url.href, \"store\") === url.href", "sites", WEB_DATA),
	m("L143: a search sends personal data", WEB_SITES, "if (redact(w, \"store\") !== w)", "if (redact(w, \"store\") === \"\")", "sites", WEB_DATA),
	m("L143: a task runs a search its type does not name", WEB_SITES, "if (!s || !allowed.includes(name))", "if (!s)", "sites", WEB_WORDS),
	m("L143: a task type may read a site kept for its search", WEB_SITES, "SITES.filter((s) => s.pages).map(", "SITES.map(", "sites", WEB_LIST),
	m("L143: the reader takes control's word for the list of sites", WEB_READER, "if (problem) return no(\"bad_address\", problem);", "", "web", WEB_NONE),
	m("L143: a read goes out under an owner stop", WEB_READER, "if (await cfg.stopped()) return no(\"stopped\"", "if ((await cfg.stopped()) && to.search) return no(\"stopped\"", "web", WEB_NONE),
	m("L143: a site's robots.txt is asked before every read", WEB_READER, "if (held && cfg.now() - held.at < DAY_MS) return held.robots;", "", "web", WEB_READS),
	m("L143: a site's robots.txt is held forever", WEB_READER, "if (held && cfg.now() - held.at < DAY_MS)", "if (held)", "web", WEB_READS),
	m("L143: a path robots.txt keeps from programs is read", WEB_READER, "if (!r.allows(url.pathname + url.search)) throw", "if (hop < 0) throw", "web", WEB_RULES),
	m("L143: a page is read with no ai-input=yes", WEB_READER, "if (r.ai_input === \"no\" || (!search && r.ai_input !== \"yes\")) throw", "if (r.ai_input === \"no\") throw", "web", WEB_RULES),
	m("L143: a search goes to a source that says ai-input=no", WEB_READER, "if (r.ai_input === \"no\" || (!search && r.ai_input !== \"yes\")) throw", "if (!search && r.ai_input !== \"yes\") throw", "web", WEB_SEARCH),
	m("L143: a site that cannot give its robots.txt allows every page", WEB_READER, "if (got.status !== 200 && !(got.status >= 400 && got.status < 500)) throw new Refused(\"robots\", `${host} did not", "if (got.status < 0) throw new Refused(\"robots\", `${host} did not", "web", WEB_SEARCH),
	m("L143: a site's own delay is ignored", WEB_READER, "at + Math.max(PAUSE_MS, delay_s * 1000)", "at + PAUSE_MS", "web", WEB_RULES),
	m("L143: two requests to a site stand at once", WEB_READER, "if (at > cfg.now()) await cfg.wait(at - cfg.now());", "", "web", WEB_READS),
	m("L143: a request is recorded after it left", WEB_READER, "\t\tawait cfg.record(operation, url);\n\t\ttry {\n\t\t\treturn await cfg.get(url, signal);", "\t\ttry {\n\t\t\tconst got = await cfg.get(url, signal);\n\t\t\tawait cfg.record(operation, url);\n\t\t\treturn got;", "web", WEB_READS),
	m("L143: a redirect leaves the task's sites", WEB_READER, "pageAddress(new URL(got.location, url.href).href, hosts) : null", "({ ok: true, url: new URL(got.location, url.href) } as ReturnType<typeof pageAddress>) : null", "web", WEB_HOPS),
	m("L143: a redirect has no end", WEB_READER, "if (hop === HOPS || !to?.ok)", "if (hop === HOPS + 9 || !to?.ok)", "web", WEB_HOPS),
	m("L143: an error page is kept as the page", WEB_READER, "if (got.status !== 200) throw new Refused(\"http_error\"", "if (got.status < 0) throw new Refused(\"http_error\"", "web", WEB_ENDS),
	m("L143: a page that needs its scripts is kept empty", WEB_READER, "if (!t.text) throw", "if (t.text === null) throw", "web", WEB_ENDS),
	m("L143: a page's text is kept unredacted", WEB_READER, "const text = redact(s.slice(0, limit).replaceAll(\"\\0\", \"\").replace(/\\S{1000}(?=\\S)/g, \"$& \"), \"store\").slice(0, limit);", "const text = s.slice(0, limit).replaceAll(\"\\0\", \"\").replace(/\\S{1000}(?=\\S)/g, \"$& \").slice(0, limit);", "web", WEB_READS),
	m("L143: a page's links leave the task's sites", WEB_READER, "[pageAddress(new URL(h, at.href).href, hosts)]", "[{ ok: true as const, url: new URL(h, at.href) }]", "web", WEB_READS),
	m("L143: a search keeps every field its source sent", WEB_READER, "search.keep.flatMap((k) => (typeof r === \"object\"", "Object.keys(r ?? {}).flatMap((k) => (typeof r === \"object\"", "web", WEB_SEARCH),
	m("L143: a private address is connected to", WEB_HTTP, "all.find((a) => !isPublic(a.address))", "all.every((a) => !isPublic(a.address)) ? all[0] : undefined", "web", WEB_PUBLIC),
	m("L143: Azure's own platform address is public", WEB_HTTP, ", [\"168.63.129.16\", 32]", "", "web", WEB_PUBLIC),
	m("L143: an IPv6 address outside the public range passes", WEB_HTTP, "PUBLIC_V6.check(address, \"ipv6\") && !NOT_PUBLIC", "!NOT_PUBLIC", "web", WEB_PUBLIC),
	m("L143: the request looks names up by itself", WEB_HTTP, "lookup: o.lookup ?? publicLookup(), ", "", "web", WEB_GET),
	m("L143: a page of any size is read whole", WEB_HTTP, "if (size > BODY_LIMIT) {", "if (size < 0) {", "web", WEB_GET),
	m("L143: a compressed answer is read as text", WEB_HTTP, "if (encoding !== \"identity\") {", "if (encoding === \"\") {", "web", WEB_GET),
	m("L143: the shortest robots.txt rule decides", WEB_ROBOTS_TS, "b.path.length - a.path.length || ", "a.path.length - b.path.length || ", "web", WEB_ROBOTS),
	m("L143: a disallow wins a tie", WEB_ROBOTS_TS, "Number(b.allow) - Number(a.allow)", "Number(a.allow) - Number(b.allow)", "web", WEB_ROBOTS),
	m("L143: the group for all still holds beside our own", WEB_ROBOTS_TS, "const mine = own.length ? own : groups.filter((g) => g.agents.includes(\"*\"));", "const mine = groups.filter((g) => own.includes(g) || g.agents.includes(\"*\"));", "web", WEB_ROBOTS),
	m("L143: a page's script is read as its text", WEB_PAGE, "new Set([\"script\", \"style\",", "new Set([\"style\",", "web", WEB_TEXT),
	m("L143: a page's menu is read as its text", WEB_PAGE, "\t\tif (aside) return;\n", "", "web", WEB_TEXT),
	m("L143: a page's text outside its <main> is kept", WEB_PAGE, "text: tidy(main.join(\"\")) || tidy(all.join(\"\"))", "text: tidy(all.join(\"\"))", "web", WEB_TEXT),
	m("L143: a task reads without end", WEB_STORE, "n.task >= x.reads ? (\"budget\" as const) : ", "", "maindb", WEB_PORT),
	m("L143: a site is read without end", WEB_STORE, "n.site >= x.per_day ? (\"site_limit\" as const) : null", "null", "maindb", WEB_PORT),
	m("L143: a read that ended is written again", WEB_SQL, "if old.ended_at is not null then", "if false then", "maindb", WEB_PORT),
	m("L143: a run reads for another task, or after it ended", WEB_SQL, "if not exists (select from agent_run r where r.id = new.run and r.task = new.task and r.entity = new.entity and r.finished_at is null) then", "if false then", "maindb", WEB_PORT),
	m("L143: the executor serves no owner stop to the web reader", MAIN, "\t\t\tstopped,\n\t\t\tnow,\n\t\t\twait: (ms) => clock.sleep(ms),", "\t\t\tstopped: async () => false,\n\t\t\tnow,\n\t\t\twait: (ms) => clock.sleep(ms),", "maindb", WEB_PORT),
	// L147: a closing venture's repository.
	m("L147: the executor archives on control's word alone", PROJECT, "rows[0].due !== true) throw", "rows[0].due === null) throw", "projectdb", ARCHIVED),
	m("L147: a running venture's repository is due", ARCHIVE_SQL, "b.state in ('winding_down', 'commercially_closed', 'financially_closed') and ", "", "projectdb", ARCHIVED),
	m("L147: a commercially closed venture's repository is never due", ARCHIVE_SQL, "'winding_down', 'commercially_closed', 'financially_closed'", "'winding_down', 'financially_closed'", "projectdb", ARCHIVED),
	m("L147: a financially closed venture's repository is never due", ARCHIVE_SQL, "'winding_down', 'commercially_closed', 'financially_closed'", "'winding_down', 'commercially_closed'", "projectdb", NO_ARCHIVE),
	m("L147: a repository another step still needs is due", ARCHIVE_SQL, "s.teardown = 'started'", "s.teardown <> 'done'", "projectdb", ARCHIVED),
	m("L147: any configure step's teardown is the repository's", ARCHIVE_SQL, "where d ->> 'id' = s.step and d", "where d", "projectdb", ARCHIVED),
	m("L147: a repository step of any kind is due", ARCHIVE_SQL, "s.kind = 'configure' and ", "", "projectdb", ARCHIVED),
	m("L147: a repository is archived every minute", ARCHIVE_SQL, "e.type = 'repository.archived' and e.business = p_business", "false", "projectdb", ARCHIVED),
	m("L147: a project GitLab does not find counts as archived", PROJECT, "if (made.unrecorded || made.projects.length) throw", "if (made.unrecorded) throw", "projectdb", NO_ARCHIVE),
	m("L147: a cut-off create counts as no project", PROJECT, "if (made.unrecorded || made.projects.length) throw", "if (made.projects.length) throw", "projectdb", NO_ARCHIVE),
	m("L147: the archived venture's runner stays registered", PROJECT, "project ? await dropRunners(send, business) : []", "[] as number[]", "projectdb", ARCHIVED),
	m("L147: an archive GitLab did not confirm is recorded", PROJECT, "if (project && ((await send(calls.archive(business)))", "if (false && ((await send(calls.archive(business)))", "projectdb", ARCHIVED),
	m("L147: the executor cannot read its own archives", ARCHIVE_SQL, "using (type = 'repository.archived')", "using (false)", "projectdb", ARCHIVED),
	m("L147: an archived project's head is still read", RUNNERS, "e.type = 'repository.archived' and e.business = b.id", "false", "projectdb", ARCHIVED),
	m("L147: an archive waits for a VM something else starts", RUNNERS, "(work.merges.length || work.archives.length)", "work.merges.length", "runners", WORKED),
	m("L147: the dispatch minute archives nothing", RUNNERS, ", ...work.archives.map((business) => ({ business, act: () => cfg.archive(business) }))", "", "runners", WORKED),
	m("L147: the VM stops under an archive that waits", MAIN, " || work.archives.length > 0;", ";", "maindb", "L139: control's read of a library version starts the deallocated VM, reads at the version's commit, and a running sandboxed session keeps the VM past its idle minutes, with none it stops"),
	m("L147: any sender archives a project", "packages/connectors/gitlab/gitlab.ts", 'if (r.method === "POST" && ARCHIVES.test(r.path)) throw', "if (false) throw", "gitlab", RETIRE),
	m("L147: a teardown archives another venture's project", "packages/connectors/gitlab/gitlab.ts", "const own = projectOf(r) === projectPath(business);", "const own = true;", "gitlab", RETIRE),
	m("L147: a teardown's archive carries a body", "packages/connectors/gitlab/gitlab.ts", "ARCHIVES.test(r.path) && r.body === null) return;", "ARCHIVES.test(r.path)) return;", "gitlab", RETIRE),
	m("L147: a teardown changes the project", "packages/connectors/gitlab/gitlab.ts", "	if (r.method === \"DELETE\" && RUNNER.test(r.path)) return;", "	if (r.method === \"DELETE\" && RUNNER.test(r.path)) return;\n	if (own && r.method === \"PUT\") return;", "gitlab", RETIRE),
	m("L147: an archived repository's fixes are still read", WORK, " and not ${ARCHIVED(\"t.business\")}", "", "pilotdb", ASKED_ONCE),
	m("L147: an archived repository's license exceptions are still set", WORK, "'license_exception') and not ${ARCHIVED(\"b.id\")}", "'license_exception')", "pilotdb", ASKED_ONCE),
	m("L147: control's list of archives is dropped at the executor", MAIN, "archives: (b.archives ?? []) as BusinessId[]", "archives: []", "pilotdb", ASKED_ONCE),
	m("L147: the archiver's calls pass the general check", MAIN, "check: (r) => checkRetire(r, b)", "check: (r) => glAdapter.check?.(r, null)", "pilotdb", ASKED_ONCE),
];

const copy = (): string => wholeCopy(repo, "executor-mutant-");

// What failed, or null when every suite passes. The runs are capped in time, since a kill is not a catch.
async function suites(dir: string, names: readonly Suite[]): Promise<Failure | null> {
	try {
		await run(process.execPath, ["--test", "--test-concurrency=1", "--test-force-exit", "--test-timeout=120000", ...names.flatMap((n) => SUITES[n])], { cwd: dir, env: process.env, maxBuffer: 1 << 26, timeout: 15 * 60_000 });
		return null;
	} catch (err) {
		return failure(err);
	}
}

function planted(x: Mutation): string {
	const source = readFileSync(join(repo, x.file), "utf8");
	const count = source.split(x.from).length - 1;
	if (count !== 1) throw new Error(`the target text appears ${count} times in ${x.file}, not once`);
	return source.replace(x.from, () => x.to);
}

async function mutant(x: Mutation): Promise<string> {
	let source: string;
	try {
		source = planted(x);
	} catch (e) {
		return `FAIL ${x.name}: ${(e as Error).message}`;
	}
	const dir = copy();
	try {
		writeFileSync(join(dir, x.file), source);
		const failed = await judged(() => suites(dir, [x.suite]));
		if (!failed) return `FAIL ${x.name}: the tests still pass`;
		if (!failed.broken && !failed.text.split("; ").includes(x.catches)) return `FAIL ${x.name}: "${x.catches}" passed, and only ${failed.text} failed`;
		return caught(x.name, failed);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

answerCheck(repo, all);
const names = process.argv.slice(2);
const mutations = names.length ? all.filter((x) => names.some((n) => x.name.includes(n))) : all;
if (!mutations.length) {
	console.log(`FAIL no mutation's name contains ${names.join(" or ")}`);
	process.exit(1);
}
const baseline = copy();
const broken = await suites(baseline, [...new Set(mutations.map((x) => x.suite))]).finally(() => rmSync(baseline, { recursive: true, force: true }));
if (broken) {
	console.log(`FAIL the unmutated copy fails: ${broken.text}`);
	process.exit(1);
}
const lines: string[] = [];
for (const x of mutations) console.log((lines[lines.length] = await mutant(x)));
const survived = lines.filter(failsSuite).length;
console.log(survived ? `${survived} of ${mutations.length} mutations survived or broke the copy` : `all ${mutations.length} mutations caught`);
process.exit(survived ? 1 : 0);
