import * as statsService from '../services/statsService.js'

export async function getStats(req, res) {
  try {
    const { id } = req.params

    if (!id) {
      return res.status(400).json({
        success: false,
        message: 'User ID is required',
      })
    }

    const stats = await statsService.getStatsByUserId(id)

    return res.status(200).json({
      success: true,
      data: stats,
    })
  } catch (error) {
    return res.status(error.code === 'PGRST116' ? 404 : 500).json({
      success: false,
      message: error.message || 'Failed to fetch stats',
      code: error.code || 'STATS_FETCH_ERROR',
    })
  }
}
