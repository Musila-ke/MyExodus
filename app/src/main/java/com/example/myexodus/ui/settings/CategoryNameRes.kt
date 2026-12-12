package com.example.myexodus.ui.settings

import com.example.myexodus.R
import com.example.myexodus.domainintel.CategoryTaxonomy

internal fun categoryNameRes(id: Int): Int = when (id) {
    CategoryTaxonomy.SOCIAL -> R.string.category_name_social
    CategoryTaxonomy.ADULT -> R.string.category_name_adult
    CategoryTaxonomy.BETTING -> R.string.category_name_betting
    CategoryTaxonomy.VIDEO -> R.string.category_name_video
    CategoryTaxonomy.NEWS -> R.string.category_name_news
    CategoryTaxonomy.SHOPPING -> R.string.category_name_shopping
    else -> R.string.categories_title
}
