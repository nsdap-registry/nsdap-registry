import { route } from '@stacksjs/router'

/**
 * Transcription and operator tool routes.
 *
 * Progressive-enhancement HTML form posts run behind Stacks' built-in
 * `same-origin` middleware (Fetch Metadata + Origin/Referer validation) and
 * verify the HttpOnly signed contributor session inside each Action.
 */

route.get('/transcribe/crop/{id}', 'Actions/Transcribe/ShowCropAction').rateLimit(180, 'minute')
route.post('/transcribe/start', 'Actions/Transcribe/StartSessionAction').middleware('same-origin').skipCsrf().rateLimit(20, 'minute')
route.post('/transcribe/save', 'Actions/Transcribe/SaveSessionTranscriptionAction').middleware('same-origin').skipCsrf().rateLimit(60, 'minute')
route.post('/labels/manage', 'Actions/Transcribe/ManageLabelAction').middleware('same-origin').skipCsrf().rateLimit(60, 'minute')
route.post('/notes/manage', 'Actions/Transcribe/ManageNoteAction').middleware('same-origin').skipCsrf().rateLimit(60, 'minute')
route.post('/review/save', 'Actions/Transcribe/UpdateReviewAction').middleware('same-origin').skipCsrf().rateLimit(60, 'minute')
