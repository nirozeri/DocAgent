import kotlinx.coroutines.delay
import java.util.UUID

/**
 * Repository for managing items.
 */
class ItemRepository(private val tableName: String) {

    fun findById(id: String): Map<String, Any>? {
        return null
    }

    suspend fun save(item: Map<String, Any>): String {
        delay(100)
        return UUID.randomUUID().toString()
    }

    private fun validate(item: Map<String, Any>): Boolean {
        return item.isNotEmpty()
    }
}

fun generateId(): String {
    return UUID.randomUUID().toString()
}
