import { noRawSubqueryInProjection } from './no-raw-subquery-in-projection.js'

export default {
  meta: { name: 'kukan' },
  rules: { 'no-raw-subquery-in-projection': noRawSubqueryInProjection },
}
